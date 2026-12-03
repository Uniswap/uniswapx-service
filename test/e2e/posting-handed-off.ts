import { PostingHandedOffError } from '../../lib/errors/PostingHandedOffError'
import { ErrorCode } from '../../lib/handlers/base/ErrorCode'
import { HttpStatusCode } from '../../lib/HttpStatusCode'

/**
 * Whether a post's answer is legacy refusing it because the chain owner file hands the chain's
 * posting to uniswapx (OrderPoster's owner check, answered by the post handler). Only that exact
 * answer for that chain counts: any other refusal, including another INVALID_ORDER, is not it.
 */
export function isPostingHandedOff(chainId: number, status: number | undefined, body: unknown): boolean {
  if (status !== HttpStatusCode.BadRequest || typeof body !== 'object' || body === null) {
    return false
  }
  const { errorCode, detail } = body as { errorCode?: unknown; detail?: unknown }
  return errorCode === ErrorCode.InvalidOrder && detail === new PostingHandedOffError(chainId).message
}

export function warnPostingHandedOff(chainId: number, testName: string | undefined): void {
  console.warn(
    [
      '='.repeat(100),
      `LIFECYCLE TEST NOT RUN: "${testName ?? 'unknown test'}"`,
      `Legacy refused the post because the chain owner file hands chain ${chainId}'s posting to uniswapx.`,
      `Nothing here checked that chain ${chainId}'s orders open, get tracked or expire.`,
      '='.repeat(100),
    ].join('\n')
  )
}
