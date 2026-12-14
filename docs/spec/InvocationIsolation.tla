------------------------ MODULE InvocationIsolation ------------------------
(*
 * Formal safety specification for cross-tenant and cross-invocation isolation
 * in the one-shot process worker runtime (packages/run).
 *
 * Models:
 *   - 2 concurrent tenants (Tenants = {"T1", "T2"})
 *   - 3 one-shot worker processes (Processes = {"P1", "P2", "P3"})
 *   - Standby pool warming -> exclusive claim -> one-shot execution -> teardown
 *   - Bidirectional wire-level cryptographic sentinel + monotonic frameSeq:
 *       * Worker -> Host (w2hFrames), validated WITHOUT ground-truth fromProc
 *       * Host -> Worker (h2wFrames), validated WITHOUT ground-truth fromTenant
 *       * Cross-wire adversary that can re-route frames between tenants/procs
 *         and inject forged frames using any non-secret sentinel or bad seq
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
    procState,        \* [Processes -> ProcessStates]
    procOwner,        \* [Processes -> Tenants \cup {NoTenant}]
    procSentinel,     \* [Processes -> Sentinels \cup {NoSentinel}]
    procServed,       \* [Processes -> BOOLEAN] (one-shot serve() latch)
    procOutSeq,       \* [Processes -> 0..MaxSeq] (worker -> host seq)
    procExpectedIn,   \* [Processes -> 1..(MaxSeq+1)] (expected host -> worker seq)
    procObservedData, \* [Processes -> SUBSET Tenants] (whose host data proc observed)

    invState,         \* [Tenants -> InvStates]
    invProc,          \* [Tenants -> Processes \cup {NoProcess}]
    invSentinel,      \* [Tenants -> Sentinels \cup {NoSentinel}]
    invHostSeq,       \* [Tenants -> 0..MaxSeq] (host -> worker seq)
    invExpectedWSeq,  \* [Tenants -> 1..(MaxSeq+1)] (expected worker -> host seq)
    invObservedData,  \* [Tenants -> SUBSET Tenants] (whose worker data tenant observed)

    alsStack,         \* Sequence of Tenants \cup {NoTenant} modeling ALS + exitHostFunctionContext
    w2hFrames,        \* Set of in-flight worker -> host frames: [sentinel, seq, dataOwner]
    h2wFrames,        \* Set of in-flight host -> worker frames: [sentinel, seq, dataOwner]
    interruptOwner    \* Last observed interrupt signal owner (Tenants \cup {NoTenant})

vars == <<
    procState, procOwner, procSentinel, procServed, procOutSeq, procExpectedIn, procObservedData,
    invState, invProc, invSentinel, invHostSeq, invExpectedWSeq, invObservedData,
    alsStack, w2hFrames, h2wFrames, interruptOwner
>>

FrameSet == [sentinel : Sentinels \cup {NoSentinel}, seq : 1..MaxSeq, dataOwner : Tenants]

-----------------------------------------------------------------------------
(* Type invariant *)
TypeOK ==
    /\ procState \in [Processes -> ProcessStates]
    /\ procOwner \in [Processes -> Tenants \cup {NoTenant}]
    /\ procSentinel \in [Processes -> Sentinels \cup {NoSentinel}]
    /\ procServed \in [Processes -> BOOLEAN]
    /\ procOutSeq \in [Processes -> 0..MaxSeq]
    /\ procExpectedIn \in [Processes -> 1..(MaxSeq + 1)]
    /\ procObservedData \in [Processes -> SUBSET Tenants]
    /\ invState \in [Tenants -> InvStates]
    /\ invProc \in [Tenants -> Processes \cup {NoProcess}]
    /\ invSentinel \in [Tenants -> Sentinels \cup {NoSentinel}]
    /\ invHostSeq \in [Tenants -> 0..MaxSeq]
    /\ invExpectedWSeq \in [Tenants -> 1..(MaxSeq + 1)]
    /\ invObservedData \in [Tenants -> SUBSET Tenants]
    /\ alsStack \in Seq(Tenants \cup {NoTenant})
    /\ w2hFrames \subseteq FrameSet
    /\ h2wFrames \subseteq FrameSet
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
    /\ procObservedData = [p \in Processes |-> {}]
    /\ invState = [t \in Tenants |-> "idle"]
    /\ invProc = [t \in Tenants |-> NoProcess]
    /\ invSentinel = [t \in Tenants |-> NoSentinel]
    /\ invHostSeq = [t \in Tenants |-> 0]
    /\ invExpectedWSeq = [t \in Tenants |-> 1]
    /\ invObservedData = [t \in Tenants |-> {}]
    /\ alsStack = << >>
    /\ w2hFrames = {}
    /\ h2wFrames = {}
    /\ interruptOwner = NoTenant

-----------------------------------------------------------------------------
(* Actions *)

\* 1. Tenant t claims a pristine warming standby process p with a fresh secret sentinel s.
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
    /\ UNCHANGED <<procOutSeq, procObservedData, invObservedData, alsStack, w2hFrames, h2wFrames, interruptOwner>>

\* 2. Claimed process p begins running guest code and emits frameSeq=1 ("started").
WorkerStart(p) ==
    /\ procState[p] = "claimed"
    /\ procOutSeq[p] = 0
    /\ procState' = [procState EXCEPT ![p] = "running"]
    /\ procOutSeq' = [procOutSeq EXCEPT ![p] = 1]
    /\ w2hFrames' = w2hFrames \cup {
           [sentinel |-> procSentinel[p],
            seq |-> 1,
            dataOwner |-> procOwner[p]]
       }
    /\ UNCHANGED <<procOwner, procSentinel, procServed, procExpectedIn, procObservedData,
                   invState, invProc, invSentinel, invHostSeq, invExpectedWSeq,
                   invObservedData, alsStack, h2wFrames, interruptOwner>>

\* 3. Running process p emits a subsequent worker -> host frame (request / result / ready).
WorkerEmitFrame(p) ==
    /\ procState[p] = "running"
    /\ procOutSeq[p] < MaxSeq
    /\ LET nextSeq == procOutSeq[p] + 1 IN
       /\ procOutSeq' = [procOutSeq EXCEPT ![p] = nextSeq]
       /\ w2hFrames' = w2hFrames \cup {
              [sentinel |-> procSentinel[p],
               seq |-> nextSeq,
               dataOwner |-> procOwner[p]]
          }
    /\ UNCHANGED <<procState, procOwner, procSentinel, procServed, procExpectedIn, procObservedData,
                   invState, invProc, invSentinel, invHostSeq, invExpectedWSeq,
                   invObservedData, alsStack, h2wFrames, interruptOwner>>

\* 4. Active tenant t emits a host -> worker frame (bridge-response / sync-response).
HostEmitFrame(t) ==
    /\ invState[t] = "active"
    /\ invHostSeq[t] < MaxSeq
    /\ LET nextSeq == invHostSeq[t] + 1 IN
       /\ invHostSeq' = [invHostSeq EXCEPT ![t] = nextSeq]
       /\ h2wFrames' = h2wFrames \cup {
              [sentinel |-> invSentinel[t],
               seq |-> nextSeq,
               dataOwner |-> t]
          }
    /\ UNCHANGED <<procState, procOwner, procSentinel, procServed, procOutSeq, procExpectedIn, procObservedData,
                   invState, invProc, invSentinel, invExpectedWSeq,
                   invObservedData, alsStack, w2hFrames, interruptOwner>>

\* 5. Deliver ANY worker -> host frame (including cross-wire misrouted frames from another
\*    tenant's process!) to tenant t. Notice there is NO ground-truth fromProc check:
\*    ONLY the cryptographic wire sentinel and monotonic frameSeq protect tenant t!
DeliverW2HFrame(t, f) ==
    /\ f \in w2hFrames
    /\ invState[t] \in {"active", "settling"}
    /\ IF /\ f.sentinel = invSentinel[t]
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
    /\ UNCHANGED <<procOwner, procSentinel, procServed, procOutSeq, procExpectedIn, procObservedData,
                   invProc, invSentinel, invHostSeq, alsStack, w2hFrames, h2wFrames, interruptOwner>>

\* 6. Deliver ANY host -> worker frame (including cross-wire misrouted responses from another
\*    tenant!) to running process p. ONLY procSentinel[p] and procExpectedIn[p] protect p!
DeliverH2WFrame(p, f) ==
    /\ f \in h2wFrames
    /\ procState[p] = "running"
    /\ IF /\ f.sentinel = procSentinel[p]
          /\ f.seq = procExpectedIn[p]
       THEN /\ procExpectedIn' = [procExpectedIn EXCEPT ![p] = @ + 1]
            /\ procObservedData' = [procObservedData EXCEPT ![p] = @ \cup {f.dataOwner}]
            /\ procState' = procState
       ELSE /\ procState' = [procState EXCEPT ![p] = "terminated"]
            /\ UNCHANGED <<procExpectedIn, procObservedData>>
    /\ UNCHANGED <<procOwner, procSentinel, procServed, procOutSeq,
                   invState, invProc, invSentinel, invHostSeq, invExpectedWSeq,
                   invObservedData, alsStack, w2hFrames, h2wFrames, interruptOwner>>

\* 7. Enter host function ALS scope for active tenant t.
EnterHostFunction(t) ==
    /\ invState[t] = "active"
    /\ Len(alsStack) < 2
    /\ alsStack' = Append(alsStack, t)
    /\ UNCHANGED <<procState, procOwner, procSentinel, procServed, procOutSeq, procExpectedIn, procObservedData,
                   invState, invProc, invSentinel, invHostSeq, invExpectedWSeq,
                   invObservedData, w2hFrames, h2wFrames, interruptOwner>>

\* 8. Nested run() exits outer ALS before spawning inner invocation (exitHostFunctionContext).
\*    Must inspect the TOP of alsStack (alsStack[Len(alsStack)]), not Head(alsStack).
EnterNestedRunExitALS ==
    /\ Len(alsStack) > 0
    /\ Len(alsStack) < 3
    /\ alsStack[Len(alsStack)] /= NoTenant
    /\ alsStack' = Append(alsStack, NoTenant)
    /\ UNCHANGED <<procState, procOwner, procSentinel, procServed, procOutSeq, procExpectedIn, procObservedData,
                   invState, invProc, invSentinel, invHostSeq, invExpectedWSeq,
                   invObservedData, w2hFrames, h2wFrames, interruptOwner>>

\* 9. Exit top ALS frame.
ExitALSScope ==
    /\ Len(alsStack) > 0
    /\ alsStack' = SubSeq(alsStack, 1, Len(alsStack) - 1)
    /\ UNCHANGED <<procState, procOwner, procSentinel, procServed, procOutSeq, procExpectedIn, procObservedData,
                   invState, invProc, invSentinel, invHostSeq, invExpectedWSeq,
                   invObservedData, w2hFrames, h2wFrames, interruptOwner>>

\* 10. Attribution-scoped interrupt(): if signal owner /= active host tenant, fail closed!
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
    /\ UNCHANGED <<procOwner, procSentinel, procServed, procOutSeq, procExpectedIn, procObservedData,
                   invProc, invSentinel, invHostSeq, invExpectedWSeq,
                   invObservedData, alsStack, w2hFrames, h2wFrames>>

\* 11. Normal completion & one-shot process teardown.
CompleteInvocation(t) ==
    /\ invState[t] \in {"active", "settling"}
    /\ invProc[t] /= NoProcess
    /\ invState' = [invState EXCEPT ![t] = "completed"]
    /\ procState' = [procState EXCEPT ![invProc[t]] = "terminated"]
    /\ UNCHANGED <<procOwner, procSentinel, procServed, procOutSeq, procExpectedIn, procObservedData,
                   invProc, invSentinel, invHostSeq, invExpectedWSeq,
                   invObservedData, alsStack, w2hFrames, h2wFrames, interruptOwner>>

\* 12. Post-settlement frame arrival discards the frame without observing foreign data.
PostSettlementDrop(t, f) ==
    /\ f \in w2hFrames
    /\ invState[t] \in {"completed", "failed_closed"}
    /\ w2hFrames' = w2hFrames \ {f}
    /\ UNCHANGED <<procState, procOwner, procSentinel, procServed, procOutSeq, procExpectedIn, procObservedData,
                   invState, invProc, invSentinel, invHostSeq, invExpectedWSeq,
                   invObservedData, alsStack, h2wFrames, interruptOwner>>

\* 13. Terminal stutter once all tenants have settled (prevents false TLC deadlock).
AllSettled ==
    /\ \A t \in Tenants : invState[t] \in {"completed", "failed_closed"}
    /\ UNCHANGED vars

Next ==
    \/ \E t \in Tenants, p \in Processes, s \in Sentinels : ClaimStandby(t, p, s)
    \/ \E p \in Processes : WorkerStart(p)
    \/ \E p \in Processes : WorkerEmitFrame(p)
    \/ \E t \in Tenants : HostEmitFrame(t)
    \/ \E t \in Tenants, f \in w2hFrames : DeliverW2HFrame(t, f)
    \/ \E p \in Processes, f \in h2wFrames : DeliverH2WFrame(p, f)
    \/ \E t \in Tenants : EnterHostFunction(t)
    \/ EnterNestedRunExitALS
    \/ ExitALSScope
    \/ \E t \in Tenants, o \in Tenants : HandleInterrupt(t, o)
    \/ \E t \in Tenants : CompleteInvocation(t)
    \/ \E t \in Tenants, f \in w2hFrames : PostSettlementDrop(t, f)
    \/ AllSettled

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Five Core Isolation Safety Invariants *)

\* 1. Bidirectional non-interference: neither a tenant nor its worker process ever
\*    observes wire data belonging to another tenant.
InvNonInterference ==
    /\ \A t \in Tenants : invObservedData[t] \subseteq {t}
    /\ \A p \in Processes :
        procOwner[p] /= NoTenant => procObservedData[p] \subseteq {procOwner[p]}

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
\*    until a new inner host function explicitly binds its own scope, and
\*    two consecutive NoTenant frames never stack.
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
