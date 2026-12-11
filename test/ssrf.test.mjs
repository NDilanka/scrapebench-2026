import assert from 'node:assert/strict';
import test from 'node:test';
import { isPrivateIp, resolveAndValidateUrl, SsrfError, validateUrl } from '../src/bench/ssrf.mjs';

test('validateUrl accepts valid public http and https URLs', () => {
  const res = validateUrl('https://docs.context.dev/quickstart?ref=bench#top');
  assert.equal(res.hostname, 'docs.context.dev');
  assert.equal(res.url, 'https://docs.context.dev/quickstart?ref=bench#top');

  const httpRes = validateUrl('http://stripe.com/pricing');
  assert.equal(httpRes.hostname, 'stripe.com');
});

test('validateUrl rejects localhost, bare IPs, credentials, bad protocols, and non-standard ports', () => {
  const badUrls = [
    'http://localhost/admin',
    'http://sub.localhost/test',
    'http://127.0.0.1/',
    'http://0.0.0.0/',
    'http://10.0.0.5/internal',
    'http://172.16.0.1/',
    'http://192.168.1.10/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[fc00::1]/',
    'http://[fe80::1]/',
    'http://2130706433/',
    'file:///etc/passwd',
    'ftp://ftp.example.net/file',
    'javascript:alert(1)',
    'https://user:pass@stripe.com/',
    'https://stripe.com:8443/pricing',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://service.local/api',
    '',
  ];

  for (const bad of badUrls) {
    assert.throws(() => validateUrl(bad), SsrfError, `Should reject ${bad}`);
  }
});

test('isPrivateIp classifies private/reserved IPv4 and IPv6 ranges accurately', () => {
  const privateIps = [
    '0.0.0.0',
    '10.255.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.0.1',
    '224.0.0.1',
    '::',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1%eth0',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.0.0.2',
    '2001:db8::1',
  ];
  for (const ip of privateIps) {
    assert.equal(isPrivateIp(ip), true, `Expected ${ip} to be private`);
  }

  const publicIps = ['1.1.1.1', '8.8.8.8', '172.15.0.1', '172.32.0.1', '192.169.1.1', '2606:4700:4700::1111'];
  for (const ip of publicIps) {
    assert.equal(isPrivateIp(ip), false, `Expected ${ip} to be public`);
  }
});

test('resolveAndValidateUrl rejects DNS resolution to private IPs and accepts public IPs', async () => {
  await assert.rejects(
    () =>
      resolveAndValidateUrl('https://rebind.publicsite.org/', {
        lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    SsrfError
  );

  await assert.rejects(
    () =>
      resolveAndValidateUrl('https://mixed.publicsite.org/', {
        lookupFn: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ],
      }),
    SsrfError
  );

  const ok = await resolveAndValidateUrl('https://docs.context.dev/', {
    lookupFn: async () => [{ address: '104.18.10.20', family: 4 }],
  });
  assert.equal(ok.primaryAddress, '104.18.10.20');
  assert.equal(ok.family, 4);
});
