// Helpers for file I/O against UNC / SMB shares, where operations can fail transiently
// (dropped VPN, idle session, SMB cache lag) even though the same call on a local disk never would.

const TRANSIENT_CODES = [
  'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED',
  'EBUSY', 'EIO', 'EAGAIN', 'EPERM', 'EACCES', 'ENOENT', 'UNKNOWN',
]
const TRANSIENT_RE = new RegExp(`\\b(?:${TRANSIENT_CODES.join('|')})\\b`)

function isNetworkPath(p) {
  return typeof p === 'string' && (p.startsWith('\\\\') || p.startsWith('//'))
}

// Matches on code or on message, because wrapped errors (e.g. RAR extraction) lose the original code.
function isTransientIoError(e) {
  if (!e) return false
  return TRANSIENT_CODES.includes(e.code) || TRANSIENT_RE.test(e.message || '')
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// Run a synchronous fs operation, retrying transient failures with a growing delay.
// onRetry runs between attempts (e.g. to re-authenticate the share).
function retrySync(fn, { attempts = 3, delayMs = 1000, onRetry } = {}) {
  let lastErr
  for (let i = 1; i <= attempts; i++) {
    try {
      return fn()
    } catch (e) {
      lastErr = e
      if (i === attempts || !isTransientIoError(e)) break
      if (onRetry) { try { onRetry(e, i) } catch {} }
      sleepSync(delayMs * i)
    }
  }
  throw lastErr
}

module.exports = { isNetworkPath, isTransientIoError, retrySync }
