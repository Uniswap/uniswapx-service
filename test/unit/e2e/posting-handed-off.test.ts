import { isPostingHandedOff } from '../../e2e/posting-handed-off'

// The post handler's answer on a chain whose posting is handed to uniswapx, as the post-order
// contract test pins it (test/integ/contract/fixtures/post-order.ts, postingHandedOff).
const handedOffBody = (chainId: number) => ({
  detail: `Orders on chainId ${chainId} are no longer accepted by this service`,
  errorCode: 'INVALID_ORDER',
  id: 'a-request-id',
})

describe('isPostingHandedOff', () => {
  it("recognises legacy's answer for a chain whose posting is handed to uniswapx", () => {
    expect(isPostingHandedOff(1, 400, handedOffBody(1))).toBe(true)
  })

  it.each([
    ['a successful post', 201, { hash: '0x01' }],
    ['the answer for another chain', 400, handedOffBody(10)],
    ['another invalid order', 400, { detail: 'Invalid nonce', errorCode: 'INVALID_ORDER', id: 'x' }],
    ['a request validation error', 400, { detail: '"chainId" must be one of [1]', errorCode: 'VALIDATION_ERROR' }],
    ['the handed-off detail under another code', 400, { ...handedOffBody(1), errorCode: 'VALIDATION_ERROR' }],
    ['the handed-off body with another status', 500, handedOffBody(1)],
    ['too many open orders', 403, { errorCode: 'TOO_MANY_OPEN_ORDERS', id: 'x' }],
    ['an internal error', 500, { detail: 'Internal error', errorCode: 'INTERNAL_ERROR', id: 'x' }],
    ['no response at all', undefined, undefined],
    ['a 400 with no body', 400, undefined],
    ['a 400 with a text body', 400, 'Bad Request'],
  ])('does not treat %s as a hand-over', (_name, status, body) => {
    expect(isPostingHandedOff(1, status, body)).toBe(false)
  })
})
