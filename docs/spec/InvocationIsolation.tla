------------------------ MODULE InvocationIsolation ------------------------
(*
 * Formal safety specification for cross-tenant and cross-invocation isolation
 * in the one-shot process worker runtime (packages/run).
 *
 * Models:
 *   - 2 concurrent tenants (Tenants = {"T1", "T2"})
 *   - 3 one-shot worker processes (Processes = {"P1", "P2", "P3"})
 *   - Standby pool warming -> exclusive claim -> one-shot execution -> teardown
 *   - Wire-level cryptographic sentinel + monotonic per-direction frame sequence
 *   - Scoped AsyncLocalStorage (ALS) host-function context & nested run() exit
 *   - Attribution-scoped interrupt() capability tokens
 *   - Fail-closed protocol settlement and post-settlement silence
 *)

EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    Tenants,       \* e.g., {"T1", "T2"}
    Processes,     \* e.g., {"P1", "P2", "P3"}
    Sentinels,     \* Distinct opaque 128-bit wire sentinels
    MaxSeq         \* Bounded sequence horizon for model checking

ASSUME /\ Cardinality(Tenants) = 2
       /\ Cardinality(Processes) = 3
       /\ Cardinality(Sentinels) >= Cardinality(Tenants)
       /\ MaxSeq \in Nat /\ MaxSeq >= 2

NoTenant == "NONE"
NoProcess == "NONE"
NoSentinel == "NONE"

ProcessStates == {"warming", "claimed", "running", "terminated"}
InvStates == {"idle", "active", "settling", "completed", "failed_closed"}

VARIABLES
    procState,       \* [Processes -> ProcessStates]
    procOwner,       \* [Processes -> Tenants \cup {NoTenant}]
    procSentinel,    \* [Processes -> Sentinels \cup {NoSentinel}]
    procServed,      \* [Processes -> BOOLEAN] (one-shot serve() latch)
    procOutSeq,      \* [Processes -> 0..MaxSeq] (worker -> host seq)
    procExpectedIn,  \* [Processes -> 1..(MaxSeq+1)] (expected host -> worker seq)

    invState,        \* [Tenants -> InvStates]
    invProc,         \* [Tenants -> Processes \cup {NoProcess}]
    invSentinel,     \* [Tenants -> Sentinels \cup {NoSentinel}]
    invHostSeq,      \* [Tenants -> 0..MaxSeq] (host -> worker seq)
    invExpectedWSeq, \* [Tenants -> 1..(MaxSeq+1)] (expected worker -> host seq)
    invObservedData, \* [Tenants -> SUBSET Tenants] (whose data tenant observed)

    alsStack,        \* Sequence of Tenants \cup {NoTenant} modeling ALS + exitHostFunctionContext
    wireFrames,      \* Set of in-flight frames: [fromProc, toTenant, sentinel, seq, dataOwner]
    interruptOwner   \* Currently thrown interrupt signal owner (Tenants \cup {NoTenant})

vars == <<
    procState, procOwner, procSentinel, procServed, procOutSeq, procExpectedIn,
    invState, invProc, invSentinel, invHostSeq, invExpectedWSeq, invObservedData,
    alsStack, wireFrames, interruptOwner
>>

-----------------------------------------------------------------------------
(* Type invariant *)
TypeOK ==
    /\ procState \in [Processes -> ProcessStates]
    /\ procOwner \in [Processes -> Tenants \cup {NoTenant}]
    /\ procSentinel \in [Processes -> Sentinels \cup {NoSentinel}]
    /\ procServed \in [Processes -> BOOLEAN]
    /\ procOutSeq \in [Processes -> 0..MaxSeq]
    /\ procExpectedIn \in [Processes -> 1..(MaxSeq + 1)]
    /\ invState \in [Tenants -> InvStates]
    /\ invProc \in [Tenants -> Processes \cup {NoProcess}]
    /\ invSentinel \in [Tenants -> Sentinels \cup {NoSentinel}]
    /\ invHostSeq \in [Tenants -> 0..MaxSeq]
    /\ invExpectedWSeq \in [Tenants -> 1..(MaxSeq + 1)]
    /\ invObservedData \in [Tenants -> SUBSET Tenants]
    /\ interruptOwner \in Tenants \cup {NoTenant}

-----------------------------------------------------------------------------
(* Initial state: 3 warming standby processes, 2 idle tenants, empty ALS *)
Init ==
    /\ procState = [p \in Processes |-> "warming"]
    /\ procOwner = [p \in Processes |-> NoTenant]
    /\ procSentinel = [p \in Processes |-> NoSentinel]
    /\ procServed = [p \in Processes |-> FALSE]
    /\ procOutSeq = [p \in Processes |-> 0]
    /\ procExpectedIn = [p \in Processes |-> 1]
    /\ invState = [t \in Tenants |-> "idle"]
    /\ invProc = [t \in Tenants |-> NoProcess]
    /\ invSentinel = [t \in Tenants |-> NoSentinel]
    /\ invHostSeq = [t \in Tenants |-> 0]
    /\ invExpectedWSeq = [t \in Tenants |-> 1]
    /\ invObservedData = [t \in Tenants |-> {}]
    /\ alsStack = << >>
    /\ wireFrames = {}
    /\ interruptOwner = NoTenant

-----------------------------------------------------------------------------
(* Actions *)

\* 1. Tenant t claims a pristine warming standby process p with a fresh sentinel s.
ClaimStandby(t, p, s) ==
    /\ invState[t] = "idle"
    /\ procState[p] = "warming"
    /\ procOwner[p] = NoTenant
    /\ procServed[p] = FALSE
    /\ \A t2 \in Tenants : invSentinel[t2] /= s
    /\ \A p2 \in Processes : procSentinel[p2] /= s
    /\ procState' = [procState EXCEPT ![p] = "claimed"]
    /\ procOwner' = [procOwner EXCEPT ![p] = t]
    /\ procSentinel' = [procSentinel EXCEPT ![p] = s]
    /\ procServed' = [procServed EXCEPT ![p] = TRUE]
    /\ procExpectedIn' = [procExpectedIn EXCEPT ![p] = 2]
    /\ invState' = [invState EXCEPT ![t] = "active"]
    /\ invProc' = [invProc EXCEPT ![t] = p]
    /\ invSentinel' = [invSentinel EXCEPT ![t] = s]
    /\ invHostSeq' = [invHostSeq EXCEPT ![t] = 1]
    /\ invExpectedWSeq' = [invExpectedWSeq EXCEPT ![t] = 1]
    /\ UNCHANGED <<procOutSeq, invObservedData, alsStack, wireFrames, interruptOwner>>

\* 2. Claimed process p begins running guest code and emits frameSeq=1 ("started").
WorkerStart(p) ==
    /\ procState[p] = "claimed"
    /\ procOutSeq[p] = 0
    /\ procState' = [procState EXCEPT ![p] = "running"]
    /\ procOutSeq' = [procOutSeq EXCEPT ![p] = 1]
    /\ wireFrames' = wireFrames \cup {
           [fromProc |-> p,
            toTenant |-> procOwner[p],
            sentinel |-> procSentinel[p],
            seq |-> 1,
            dataOwner |-> procOwner[p]]
       }
    /\ UNCHANGED <<procOwner, procSentinel, procServed, procExpectedIn,
                   invState, invProc, invSentinel, invHostSeq, invExpectedWSeq,
                   invObservedData, alsStack, interruptOwner>>

\* 3. Running process p emits a subsequent frame (bridge request / result / ready).
WorkerEmitFrame(p) ==
    /\ procState[p] = "running"
    /\ procOutSeq[p] < MaxSeq
    /\ LET nextSeq == procOutSeq[p] + 1 IN
       /\ procOutSeq' = [procOutSeq EXCEPT ![p] = nextSeq]
       /\ wireFrames' = wireFrames \cup {
              [fromProc |-> p,
               toTenant |-> procOwner[p],
               sentinel |-> procSentinel[p],
               seq |-> nextSeq,
               dataOwner |-> procOwner[p]]
          }
    /\ UNCHANGED <<procState, procOwner, procSentinel, procServed, procExpectedIn,
                   invState, invProc, invSentinel, invHostSeq, invExpectedWSeq,
                   invObservedData, alsStack, interruptOwner>>

\* 4. Adversarial cross-wire fault: frame delivered to wrong tenant or with forged sentinel/seq.
\*    Manager validates (fromProc = invProc[t], sentinel = invSentinel[t], seq = invExpectedWSeq[t]).
\*    Valid frames advance state; invalid frames fail closed without observing foreign data.
DeliverFrame(t, f) ==
    /\ f \in wireFrames
    /\ invState[t] = "active"
    /\ IF /\ f.fromProc = invProc[t]
          /\ f.sentinel = invSentinel[t]
          /\ f.seq = invExpectedWSeq[t]
       THEN /\ invExpectedWSeq' = [invExpectedWSeq EXCEPT ![t] = @ + 1]
            /\ invObservedData' = [invObservedData EXCEPT ![t] = @ \cup {f.dataOwner}]
            /\ invState' = invState
            /\ procState' = procState
       ELSE /\ invState' = [invState EXCEPT ![t] = "failed_closed"]
            /\ procState' = IF invProc[t] /= NoProcess
                            THEN [procState EXCEPT ![invProc[t]] = "terminated"]
                            ELSE procState
            /\ UNCHANGED <<invExpectedWSeq, invObservedData>>
    /\ UNCHANGED <<procOwner, procSentinel, procServed, procOutSeq, procExpectedIn,
                   invProc, invSentinel, invHostSeq, alsStack, wireFrames, interruptOwner>>

\* 5. Enter host function ALS scope for active tenant t.
EnterHostFunction(t) ==
    /\ invState[t] = "active"
    /\ Len(alsStack) < 2
    /\ alsStack' = Append(alsStack, t)
    /\ UNCHANGED <<procState, procOwner, procSentinel, procServed, procOutSeq, procExpectedIn,
                   invState, invProc, invSentinel, invHostSeq, invExpectedWSeq,
                   invObservedData, wireFrames, interruptOwner>>

\* 6. Nested run() exits outer ALS before spawning inner invocation (exitHostFunctionContext).
EnterNestedRunExitALS ==
    /\ Len(alsStack) > 0
    /\ Len(alsStack) < 3
    /\ Head(alsStack) /= NoTenant
    /\ alsStack' = Append(alsStack, NoTenant)
    /\ UNCHANGED <<procState, procOwner, procSentinel, procServed, procOutSeq, procExpectedIn,
                   invState, invProc, invSentinel, invHostSeq, invExpectedWSeq,
                   invObservedData, wireFrames, interruptOwner>>

\* 7. Exit top ALS frame.
ExitALSScope ==
    /\ Len(alsStack) > 0
    /\ alsStack' = SubSeq(alsStack, 1, Len(alsStack) - 1)
    /\ UNCHANGED <<procState, procOwner, procSentinel, procServed, procOutSeq, procExpectedIn,
                   invState, invProc, invSentinel, invHostSeq, invExpectedWSeq,
                   invObservedData, wireFrames, interruptOwner>>

\* 8. Attribution-scoped interrupt(): if signal owner /= active host tenant, fail closed!
HandleInterrupt(t, owner) ==
    /\ invState[t] = "active"
    /\ Len(alsStack) > 0
    /\ alsStack[Len(alsStack)] = t
    /\ owner \in Tenants
    /\ interruptOwner' = owner
    /\ IF owner = t
       THEN /\ invState' = [invState EXCEPT ![t] = "settling"]
            /\ procState' = procState
       ELSE /\ invState' = [invState EXCEPT ![t] = "failed_closed"]
            /\ procState' = [procState EXCEPT ![invProc[t]] = "terminated"]
    /\ UNCHANGED <<procOwner, procSentinel, procServed, procOutSeq, procExpectedIn,
                   invProc, invSentinel, invHostSeq, invExpectedWSeq,
                   invObservedData, alsStack, wireFrames>>

\* 9. Normal completion & one-shot process teardown.
CompleteInvocation(t) ==
    /\ invState[t] \in {"active", "settling"}
    /\ invProc[t] /= NoProcess
    /\ invState' = [invState EXCEPT ![t] = "completed"]
    /\ procState' = [procState EXCEPT ![invProc[t]] = "terminated"]
    /\ UNCHANGED <<procOwner, procSentinel, procServed, procOutSeq, procExpectedIn,
                   invProc, invSentinel, invHostSeq, invExpectedWSeq,
                   invObservedData, alsStack, wireFrames, interruptOwner>>

\* 10. Post-settlement frame arrival must never cause data observation or mutation.
PostSettlementDrop(t, f) ==
    /\ f \in wireFrames
    /\ invState[t] \in {"completed", "failed_closed"}
    /\ UNCHANGED vars

Next ==
    \/ \E t \in Tenants, p \in Processes, s \in Sentinels : ClaimStandby(t, p, s)
    \/ \E p \in Processes : WorkerStart(p)
    \/ \E p \in Processes : WorkerEmitFrame(p)
    \/ \E t \in Tenants, f \in wireFrames : DeliverFrame(t, f)
    \/ \E t \in Tenants : EnterHostFunction(t)
    \/ EnterNestedRunExitALS
    \/ ExitALSScope
    \/ \E t \in Tenants, o \in Tenants : HandleInterrupt(t, o)
    \/ \E t \in Tenants : CompleteInvocation(t)
    \/ \E t \in Tenants, f \in wireFrames : PostSettlementDrop(t, f)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Five Core Isolation Safety Invariants *)

\* 1. Non-interference: no tenant ever observes data belonging to another tenant.
InvNonInterference ==
    \A t \in Tenants : invObservedData[t] \subseteq {t}

\* 2. Exclusive ownership: no two distinct tenants ever share a process or sentinel,
\*    and no warming process has an owner or has been served.
InvExclusiveOwnership ==
    /\ \A t1, t2 \in Tenants :
        (t1 /= t2 /\ invProc[t1] /= NoProcess) => invProc[t1] /= invProc[t2]
    /\ \A t1, t2 \in Tenants :
        (t1 /= t2 /\ invSentinel[t1] /= NoSentinel) => invSentinel[t1] /= invSentinel[t2]
    /\ \A p \in Processes :
        procState[p] = "warming" => (procOwner[p] = NoTenant /\ procServed[p] = FALSE)

\* 3. Causal binding: every active/settling tenant is bound to a process whose
\*    owner and sentinel match the tenant's own identity and sentinel.
InvCausalBinding ==
    \A t \in Tenants :
        invState[t] \in {"active", "settling"} =>
            /\ invProc[t] /= NoProcess
            /\ procOwner[invProc[t]] = t
            /\ procSentinel[invProc[t]] = invSentinel[t]
            /\ procServed[invProc[t]] = TRUE

\* 4. Nested context isolation: once exitHostFunctionContext pushes NoTenant,
\*    the active top of the ALS stack is never leaked from the outer tenant
\*    until a new inner host function explicitly binds its own scope.
InvNestedContextIsolation ==
    \A i \in 1..Len(alsStack) :
        (i > 1 /\ alsStack[i] = NoTenant) => alsStack[i - 1] /= NoTenant

\* 5. No post-settlement leak: once an invocation reaches completed or failed_closed,
\*    its bound process is terminated and its observed data never includes a foreign tenant.
InvNoPostSettlementLeak ==
    \A t \in Tenants :
        invState[t] \in {"completed", "failed_closed"} =>
            /\ (invProc[t] /= NoProcess => procState[invProc[t]] = "terminated")
            /\ invObservedData[t] \subseteq {t}

=============================================================================
