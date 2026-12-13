import { randomBytes } from 'node:crypto';
export const fakeKey = () => 'sk-' + randomBytes(24).toString('hex');
export const workspace = 'https://ws-test.cn-beijing.maas.aliyuncs.com';
export async function virtualPRF(page, hasPrf = true) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send(
    'WebAuthn.addVirtualAuthenticator',
    {
      options: {
        protocol: 'ctap2',
        ctap2Version: 'ctap2_1',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
        hasPrf,
      },
    },
  );
  return () => cdp.send('WebAuthn.clearCredentials', { authenticatorId });
}
export async function setupLocal(page) {
  await page.click('#pairCreate');
  await unlockLocal(page);
}
export async function unlockLocal(page) {
  await page.click('#localPasskey');
  await page.waitForFunction(() => $('storage').textContent.length > 0);
}
export async function setKey(page, value) {
  await page.click('nav [data-view="options"]');
  await page.fill('#workspaceURL', workspace);
  await page.fill('#deviceKey', value);
  await page.click('#saveDevice');
  await page.waitForFunction(
    () =>
      !$('saveDevice').disabled &&
      $('deviceStatus').textContent.includes('已配置'),
  );
}
