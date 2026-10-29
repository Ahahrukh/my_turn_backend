// GET /geo/pincode/:pincode: city (district) and state from India Post, cached for a day; unknown pincodes are 404 and
// an outage is 502 (the form then lets the user type the city). India Post is a mock fetch.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { start, stop, api, auth, otpLogin } from './helpers.js';

let ctx, user;
const indiaPost = { calls: 0, mode: 'ok' };
const answer = (offices) => ({ ok: true, json: async () => [{ Status: 'Success', PostOffice: offices }] });
const office = (name) => ({ Name: name, District: 'Dehradun', State: 'Uttarakhand', Block: 'Dehradun' });
before(
  async () => {
    ctx = await start({}, async () => {
      const { createGeo } = await import('../src/modules/geo/geo.service.js');
      return {
        geo: createGeo({
          fetch: async (url) => {
            indiaPost.calls++;
            if (indiaPost.mode === 'down') throw new Error('network down');
            if (url.endsWith('/000000')) return answer([]);
            if (url.endsWith('/999999')) return { ok: true, json: async () => [{ Status: 'Error', PostOffice: null }] };
            return answer([office('Rajpur'), office('Dehradun GPO')]);
          },
          timeoutMs: 50,
        }),
      };
    });
    user = await otpLogin(ctx, '9871111111', 'Pin Tester');
  },
  { timeout: 240000 },
);
after(async () => stop(ctx?.repl));

test('a pincode gives the city and state, from the cache the second time', async () => {
  const res = await request(ctx.app).get(`${api}/geo/pincode/248001`).set(auth(user));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.data, {
    pincode: '248001',
    city: 'Dehradun',
    district: 'Dehradun',
    state: 'Uttarakhand',
    area: 'Rajpur',
    offices: ['Rajpur', 'Dehradun GPO'],
  });
  const calls = indiaPost.calls;
  const again = await request(ctx.app).get(`${api}/geo/pincode/248001`).set(auth(user));
  assert.equal(again.status, 200);
  assert.equal(indiaPost.calls, calls);
});

test('unknown pincodes, bad input, outages and anonymous calls', async () => {
  const unknown = await request(ctx.app).get(`${api}/geo/pincode/999999`).set(auth(user));
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, 'PINCODE_NOT_FOUND');
  const empty = await request(ctx.app).get(`${api}/geo/pincode/000000`).set(auth(user));
  assert.equal(empty.status, 422); // leading zero is not a pincode
  const short = await request(ctx.app).get(`${api}/geo/pincode/2480`).set(auth(user));
  assert.equal(short.status, 422);
  assert.equal(short.body.error.code, 'VALIDATION_ERROR');
  indiaPost.mode = 'down';
  const down = await request(ctx.app).get(`${api}/geo/pincode/110001`).set(auth(user));
  assert.equal(down.status, 502);
  assert.equal(down.body.error.code, 'GATEWAY_ERROR');
  indiaPost.mode = 'ok';
  const anonymous = await request(ctx.app).get(`${api}/geo/pincode/248001`);
  assert.equal(anonymous.status, 401);
});
