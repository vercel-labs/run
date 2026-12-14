import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRunner,
  getHostFunctionContext,
  isRunInterruptedResult,
  run,
  setMaxWorkers,
} from './index.js';

interface TenantFixture {
  readonly id: string;
  readonly canary: string;
  readonly nestedCanary: string;
  readonly moduleCanary: string;
  readonly errorCanary: string;
  readonly resolutionCanary: string;
}

const TENANT_COUNT = 16;

const createTenants = (): TenantFixture[] =>
  Array.from({ length: TENANT_COUNT }, (_, index) => ({
    canary: `CANARY_T${index}_MAIN_${randomBytes(16).toString('hex')}`,
    errorCanary: `CANARY_T${index}_ERR_${randomBytes(16).toString('hex')}`,
    id: `tenant-${index}`,
    moduleCanary: `CANARY_T${index}_MOD_${randomBytes(16).toString('hex')}`,
    nestedCanary: `CANARY_T${index}_NEST_${randomBytes(16).toString('hex')}`,
    resolutionCanary: `CANARY_T${index}_RES_${randomBytes(16).toString('hex')}`,
  }));

const assertNoForeignCanaries = (
  payload: unknown,
  ownerIndex: number,
  tenants: readonly TenantFixture[],
): void => {
  const serialized = JSON.stringify(payload);
  for (const [index, tenant] of tenants.entries()) {
    if (index === ownerIndex) {
      continue;
    }
    expect(serialized).not.toContain(tenant.canary);
    expect(serialized).not.toContain(tenant.nestedCanary);
    expect(serialized).not.toContain(tenant.moduleCanary);
    expect(serialized).not.toContain(tenant.errorCanary);
    expect(serialized).not.toContain(tenant.resolutionCanary);
  }
};

describe('16-tenant real-process isolation canary chaos', () => {
  afterEach(() => {
    setMaxWorkers(undefined);
  });

  it('maintains zero cross-tenant canary leakage across async/sync host functions, modules, console, errors, continuations, and nested run()', async () => {
    setMaxWorkers(32);
    const tenants = createTenants();
    const continuationSecret =
      'canary-chaos-shared-continuation-secret-32-bytes';

    const runner = createRunner({
      continuationSecret,
      requireContinuationContext: true,
      syncHostFunctions: {
        syncVault: {
          echo: (value: string) => {
            const ctx = getHostFunctionContext();
            return `sync:${ctx.invocationId}:${value}`;
          },
        },
      },
    });

    const consoleLines: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
      chunk: string | Uint8Array,
    ) => {
      consoleLines.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
      );
      return true;
    }) as typeof process.stdout.write);

    let outcomes;
    try {
      outcomes = await Promise.all(
        tenants.map(async (tenant, index) => {
          const observedAsyncArgs: string[] = [];
          const observedModuleSpecifiers: string[] = [];

          const hostFunctions = {
            vault: {
              asyncEcho: async (value: string) => {
                const ctx = getHostFunctionContext();
                observedAsyncArgs.push(value);
                // Deterministic staggered jitter to maximize cross-tenant interleaving.
                await delay((index % 4) * 5);
                expect(getHostFunctionContext().invocationId).toBe(
                  ctx.invocationId,
                );
                return `async:${value}:${tenant.canary}`;
              },
              pauseForApproval: () => {
                const ctx = getHostFunctionContext();
                if (ctx.resume === undefined) {
                  return ctx.interrupt({
                    canary: tenant.canary,
                    tenantId: tenant.id,
                  });
                }
                return `${String(ctx.resume.resolution)}:${tenant.canary}`;
              },
              runNested: async () => {
                const outerCtx = getHostFunctionContext();
                const nested = await run({
                  hostFunctions: {
                    nestedVault: {
                      read: () => {
                        const innerCtx = getHostFunctionContext();
                        expect(innerCtx.invocationId).not.toBe(
                          outerCtx.invocationId,
                        );
                        return tenant.nestedCanary;
                      },
                    },
                  },
                  limits: { memoryLimitBytes: 16 * 1024 * 1024 },
                  source: 'return await nestedVault.read();',
                });
                expect(getHostFunctionContext().invocationId).toBe(
                  outerCtx.invocationId,
                );
                if (nested.status !== 'completed') {
                  throw new Error('Expected nested run to complete');
                }
                return nested.value;
              },
            },
          };

          // Even-indexed tenants omit memoryLimitBytes so they exercise the
          // default 64 MiB prewarmed standby (*active = w) fast path under chaos.
          const tenantLimits =
            index % 2 === 0
              ? undefined
              : { memoryLimitBytes: 16 * 1024 * 1024 };
          const moduleSpecifier = `secret-${tenant.id}-${tenant.moduleCanary}.js`;
          const moduleLoader = {
            identity: `loader-${tenant.id}`,
            load: (specifier: string) => {
              observedModuleSpecifiers.push(specifier);
              if (specifier === moduleSpecifier) {
                return `export const modSecret = ${JSON.stringify(tenant.moduleCanary)};`;
              }
              throw new Error(`Unknown module ${specifier}`);
            },
          };

          // Phase 1: Interrupting run with async + sync + module + console + nested run
          const source = `
              console.log(${JSON.stringify(`CONSOLE:${tenant.id}:${tenant.canary}`)});
              const mod = await import(${JSON.stringify(moduleSpecifier)});
              const s = syncVault.echo(${JSON.stringify(tenant.canary)});
              const a = await vault.asyncEcho(${JSON.stringify(tenant.canary)});
              const n = await vault.runNested();
              const approval = await vault.pauseForApproval();
              return {
                a,
                approval,
                mod: mod.modSecret,
                n,
                s,
                src: ${JSON.stringify(tenant.canary)},
              };
            `;

          const first = await runner.run({
            continuationContext: { tenantId: tenant.id },
            hostFunctions,
            ...(tenantLimits === undefined ? {} : { limits: tenantLimits }),
            moduleLoader,
            source,
            sourceType: 'function-body',
          });

          expect(isRunInterruptedResult(first)).toBe(true);
          if (!isRunInterruptedResult(first)) {
            throw new Error(`Expected interruption for ${tenant.id}`);
          }
          assertNoForeignCanaries(first.interruptions, index, tenants);
          expect(JSON.stringify(first.interruptions)).toContain(tenant.canary);

          // Cross-tenant continuation replay attempt against the next tenant must fail closed!
          const otherTenant = tenants[(index + 1) % TENANT_COUNT];
          if (otherTenant !== undefined) {
            await expect(
              runner.run({
                continuation: first.continuation,
                continuationContext: { tenantId: otherTenant.id },
                hostFunctions,
                ...(tenantLimits === undefined ? {} : { limits: tenantLimits }),
                moduleLoader,
                resolutions: [
                  {
                    interruptionId: first.interruptions[0]?.id ?? '',
                    value: 'forged',
                  },
                ],
                source,
                sourceType: 'function-body',
              }),
            ).rejects.toMatchObject({ code: 'RUN_PROTOCOL_ERROR' });
          }

          // Phase 2: Legitimate continuation resume for this tenant
          const resumed = await runner.run({
            continuation: first.continuation,
            continuationContext: { tenantId: tenant.id },
            hostFunctions,
            ...(tenantLimits === undefined ? {} : { limits: tenantLimits }),
            moduleLoader,
            resolutions: [
              {
                interruptionId: first.interruptions[0]?.id ?? '',
                value: tenant.resolutionCanary,
              },
            ],
            source,
            sourceType: 'function-body',
          });

          expect(resumed.status).toBe('completed');
          if (resumed.status !== 'completed') {
            throw new Error(`Expected completion for ${tenant.id}`);
          }

          // Phase 3: Tenant-specific error isolation check
          const err = await runner
            .run({
              continuationContext: { tenantId: tenant.id },
              ...(tenantLimits === undefined ? {} : { limits: tenantLimits }),
              source: `throw new Error(${JSON.stringify(tenant.errorCanary)});`,
            })
            .catch((error: unknown) => error);

          expect(err).toBeInstanceOf(Error);
          const errorMessage = (err as Error).message;
          expect(errorMessage).toContain(tenant.errorCanary);

          return {
            errorMessage,
            index,
            observedAsyncArgs,
            observedModuleSpecifiers,
            tenant,
            value: resumed.value,
          };
        }),
      );
    } finally {
      stdoutSpy.mockRestore();
    }

    expect(outcomes).toHaveLength(TENANT_COUNT);
    for (const outcome of outcomes) {
      const { index, tenant, value, errorMessage } = outcome;
      const serializedValue = JSON.stringify(value);
      expect(serializedValue).toContain(tenant.canary);
      expect(serializedValue).toContain(tenant.nestedCanary);
      expect(serializedValue).toContain(tenant.moduleCanary);
      expect(serializedValue).toContain(tenant.resolutionCanary);
      assertNoForeignCanaries(value, index, tenants);
      assertNoForeignCanaries(errorMessage, index, tenants);
      assertNoForeignCanaries(outcome.observedAsyncArgs, index, tenants);
      assertNoForeignCanaries(outcome.observedModuleSpecifiers, index, tenants);
      const tenantConsoleLines = consoleLines.filter(line =>
        line.includes(`CONSOLE:${tenant.id}:`),
      );
      expect(tenantConsoleLines.length).toBeGreaterThanOrEqual(2);
      for (const line of tenantConsoleLines) {
        expect(line).toBe(`CONSOLE:${tenant.id}:${tenant.canary}\n`);
        assertNoForeignCanaries(line, index, tenants);
      }
    }
  }, 30_000);
});
