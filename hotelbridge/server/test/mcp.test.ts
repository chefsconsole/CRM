import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startTestApp, type TestEnv } from './helpers.js';

let env: TestEnv;
const TOKEN = 'test-mcp-token-0123456789abcdef';
beforeAll(async () => { env = await startTestApp({ INTAKE_API_TOKEN: TOKEN }); });
afterAll(async () => { await env.close(); });

async function connect(url: string, headers: Record<string, string> = {}) {
  const client = new McpClient({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  return client;
}
const json = (r: any) => JSON.parse(r.content[0].text);

describe('MCP endpoint for Claude chats', () => {
  it('refuses a wrong token', async () => {
    const res = await fetch(`${env.base}/api/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer nope' }, body: '{}' });
    expect(res.status).toBe(401);
  });

  it('lists the tools and feeds an enquiry in, without sending anything', async () => {
    const client = await connect(`${env.base}/api/mcp`, { Authorization: `Bearer ${TOKEN}` });
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(['add_commission_booking', 'add_enquiry', 'campaign_status', 'commission_summary', 'get_request', 'list_campaigns', 'record_hotel_reply']);
    const added = json(await client.callTool({ name: 'add_enquiry', arguments: {
      campaign: { code: 'VIE27', name: 'Vienna 2027 groups', kind: 'group_rfq', region: 'Vienna', requirement: { text: 'Arrive 10 May 2027, 3 nights, 20 twins' } },
      hotels: [{ name: 'MCP Test Hotel', city: 'Vienna', countryCode: 'AT', contact: { email: 'groups@mcp-hotel.test' } }],
    } }));
    expect(added.requests[0].reference).toMatch(/^RFQ-/);
    expect(added.sends).toEqual([]);
    const status = json(await client.callTool({ name: 'campaign_status', arguments: { code: 'VIE27' } }));
    expect(status.requests[0]).toMatchObject({ hotel: 'MCP Test Hotel', status: 'Draft — not sent' });
    const reply = json(await client.callTool({ name: 'record_hotel_reply', arguments: { reference: added.requests[0].reference, from: 'groups@mcp-hotel.test', text: 'Offer attached' } }));
    expect(reply.matched).toBe(true);
    const req = json(await client.callTool({ name: 'get_request', arguments: { reference: added.requests[0].reference } }));
    expect(req.request.repliedAt).toBeTruthy();
    await client.close();
  });

  it('accepts the token in the path for clients that cannot set headers, and reports validation errors as tool errors', async () => {
    const client = await connect(`${env.base}/api/mcp/${TOKEN}`);
    // Schema violations are rejected by the protocol layer…
    await expect(client.callTool({ name: 'add_commission_booking', arguments: { guestOrGroup: 'G', checkIn: '2027-05-10', checkOut: '2027-05-12', currency: 'EUR', roomRevenueMinor: 100 } })).rejects.toThrow(/Invalid arguments/);
    // …business-rule failures come back as tool errors the chat can read.
    const bad = await client.callTool({ name: 'add_commission_booking', arguments: { guestOrGroup: 'Group A', checkIn: '2027-05-10', checkOut: '2027-05-12', currency: 'EUR', roomRevenueMinor: 100 } }) as any;
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/hotel name or the outreach request code/);
    const ok = json(await client.callTool({ name: 'add_commission_booking', arguments: { hotelName: 'MCP Test Hotel', guestOrGroup: 'Group A', checkIn: '2027-05-10', checkOut: '2027-05-13', currency: 'EUR', roomRevenueMinor: 1_500_000 } }));
    expect(ok.commissionDueMinor).toBe(150_000);
    const summary = json(await client.callTool({ name: 'commission_summary', arguments: {} }));
    expect(summary.summary[0].expectedMinor).toBe(150_000);
    await client.close();
  });
});
