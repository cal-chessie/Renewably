import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ send: vi.fn(), db: vi.fn() }))
vi.mock('@/lib/supabase', () => ({ createServiceClient: mocks.db }))
vi.mock('@/lib/postmark', () => ({ sendEmail: mocks.send, isPostmarkConfigured: () => true, getFromEmail: () => 'hello@renewably.ie' }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/crm-route-helpers', () => ({ validateCsrfOrigin: () => true }))
import { NextRequest } from 'next/server'
import { POST } from '@/app/api/contact/route'

function request(ip: string) {
  return new NextRequest('https://renewably.ie/api/contact', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ firstName: 'Test', lastName: 'Person', email: 'test@example.com', message: 'Please contact me.' }),
  })
}

describe('website enquiry delivery', () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.db.mockImplementation(() => { throw new Error('database unavailable') }) })
  it('refuses success and does not send a customer confirmation when neither destination receives the enquiry', async () => {
    mocks.send.mockResolvedValue({ success: false })
    const response = await POST(request('192.0.2.1'))
    expect(response.status).toBe(503)
    expect(mocks.send).toHaveBeenCalledTimes(1)
    expect((await response.json()).message).toContain('cal@renewably.ie')
  })
  it('notifies Cal and acknowledges a recorded enquiry when the email provider accepts it', async () => {
    mocks.send.mockResolvedValue({ success: true })
    const response = await POST(request('192.0.2.2'))
    expect(response.status).toBe(200)
    expect(mocks.send).toHaveBeenCalledTimes(2)
    expect(mocks.send.mock.calls[0][0]).toMatchObject({ to: 'cal@renewably.ie', replyTo: 'test@example.com' })
    expect(mocks.send.mock.calls[1][0]).toMatchObject({ to: 'test@example.com' })
  })
})
