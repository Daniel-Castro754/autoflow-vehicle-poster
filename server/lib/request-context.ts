import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

export type RequestExecutionCorrelation = {
  jobId?: number
  accountId?: number
  commandUid?: string
  validationId?: number
  stage?: string
  buildFingerprint?: string
  rejectionCode?: string
}

type RequestStore = {
  requestId: string
  correlation: RequestExecutionCorrelation
}

const context = new AsyncLocalStorage<RequestStore>()

export function requestIdFor(value: string | string[] | undefined): string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(value)
    ? value
    : randomUUID()
}

export function withRequestContext<T>(
  requestId: string,
  operation: () => T,
  initialCorrelation: RequestExecutionCorrelation = {},
): T {
  return context.run({ requestId, correlation: { ...initialCorrelation } }, operation)
}

export function setRequestCorrelation(patch: Partial<RequestExecutionCorrelation>) {
  const store = context.getStore()
  if (!store) return
  if (Number.isSafeInteger(patch.jobId) && (patch.jobId as number) > 0) {
    store.correlation.jobId = patch.jobId
  }
  if (Number.isSafeInteger(patch.accountId) && (patch.accountId as number) > 0) {
    store.correlation.accountId = patch.accountId
  }
  if (Number.isSafeInteger(patch.validationId) && (patch.validationId as number) > 0) {
    store.correlation.validationId = patch.validationId
  }
  if (typeof patch.commandUid === 'string' && /^[a-zA-Z0-9_-]{8,120}$/.test(patch.commandUid)) {
    store.correlation.commandUid = patch.commandUid
  }
  if (typeof patch.stage === 'string' && /^[a-z0-9_-]{1,40}$/.test(patch.stage)) {
    store.correlation.stage = patch.stage
  }
  if (
    typeof patch.buildFingerprint === 'string' &&
    /^[a-f0-9]{8,64}$/i.test(patch.buildFingerprint)
  ) {
    store.correlation.buildFingerprint = patch.buildFingerprint.toLowerCase()
  }
  if (typeof patch.rejectionCode === 'string' && /^[a-z0-9_-]{1,64}$/i.test(patch.rejectionCode)) {
    store.correlation.rejectionCode = patch.rejectionCode
  }
}

export function currentRequestId(): string | undefined {
  return context.getStore()?.requestId
}

export function currentRequestCorrelation(): RequestExecutionCorrelation {
  return { ...(context.getStore()?.correlation || {}) }
}
