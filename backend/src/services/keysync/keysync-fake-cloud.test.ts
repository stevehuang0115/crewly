import { generateMachineKeys, registrationText, signBytes, computeKeyId } from './keysync-crypto.js';
import { FakeKeysyncCloud } from './keysync-fake-cloud.js';
import { approveMachine, createGenesis, revokeMachine, type Signer } from './keysync-trust.js';

const ACCT = 'acct';
const NOW = '2026-12-02T06:00:00.000Z';

function setup() {
  const cloud = new FakeKeysyncCloud();
  const m = (id: string): Signer => ({ machineId: id, keys: generateMachineKeys() });
  const reg = async (s: Signer, genesis = false) =>
    cloud.as(s.machineId).registerMachine(s.machineId, {
      deviceName: s.machineId, signPub: s.keys.signPub, boxPub: s.keys.boxPub, keyId: computeKeyId(s.keys.signPub, s.keys.boxPub), genesis,
      selfSig: signBytes(s.keys.signPriv, Buffer.from(registrationText(s.machineId, computeKeyId(s.keys.signPub, s.keys.boxPub), s.machineId))),
    });
  return { cloud, m, reg };
}

describe('FakeKeysyncCloud (mirrors crewly-services #161)', () => {
  it('the first machine is trusted, a second genesis is refused, others start pending', async () => {
    const { cloud, m, reg } = setup();
    const G = m('G'); const A = m('A'); const B = m('B');
    expect(await reg(G, true)).toEqual({ state: 'trusted' });
    expect(await reg(A)).toEqual({ state: 'pending' });
    await expect(reg(B, true)).rejects.toMatchObject({ status: 409, code: 'genesis_exists' });
    expect(cloud.machines.size).toBe(2);
  });

  it('a registration whose proof does not match is refused', async () => {
    const { cloud, m } = setup();
    const G = m('G');
    await expect(cloud.as('G').registerMachine('G', { deviceName: 'G', signPub: G.keys.signPub, boxPub: G.keys.boxPub, keyId: computeKeyId(G.keys.signPub, G.keys.boxPub), selfSig: 'AAAA' }))
      .rejects.toMatchObject({ status: 403, code: 'bad_signature' });
  });

  describe('revocations (any registered machine may post; Cloud keeps every one)', () => {
    async function circle() {
      const s = setup();
      const G = s.m('G'); const A = s.m('A'); const B = s.m('B');
      await s.reg(G, true); await s.reg(A); await s.reg(B);
      const g = createGenesis(ACCT, G, NOW);
      await s.cloud.as('G').postCertificate('G', g.cert);
      await s.cloud.as('G').postCertificate('A', approveMachine(ACCT, G, { machineId: 'A', signPub: A.keys.signPub, boxPub: A.keys.boxPub }, 0, NOW));
      await s.cloud.as('G').postCertificate('B', approveMachine(ACCT, G, { machineId: 'B', signPub: B.keys.signPub, boxPub: B.keys.boxPub }, 0, NOW));
      return { ...s, G, A, B };
    }

    it('a trusted poster removes its target from delivery and the record is kept', async () => {
      const { cloud, G, A } = await circle();
      await cloud.as('G').revokeMachine('A', revokeMachine(ACCT, G, 'A', 0, NOW));
      expect(cloud.lastRevokeResult).toEqual({ recorded: true, duplicate: false, stateChanged: true });
      expect(cloud.machines.get('A')).toMatchObject({ state: 'revoked' });
      expect(cloud.machines.get('A')?.revocations).toHaveLength(1);
      void A;
    });

    it('a revoked machine can still post its revocation of its revoker: recorded, nothing else changes', async () => {
      const { cloud, G, A } = await circle();
      await cloud.as('G').revokeMachine('A', revokeMachine(ACCT, G, 'A', 0, NOW));
      const B = cloud.machines.get('B')!;
      expect(B.state).toBe('trusted');
      await cloud.as('A').revokeMachine('B', revokeMachine(ACCT, A, 'B', 1, NOW));
      expect(cloud.lastRevokeResult).toEqual({ recorded: true, duplicate: false, stateChanged: false });
      expect(cloud.machines.get('B')?.state).toBe('trusted');
      expect(cloud.machines.get('B')?.revocations).toHaveLength(1);
    });

    it('the same signature twice is a duplicate; a fourth distinct one by the same revoker is refused; an unregistered caller is refused', async () => {
      const { cloud, G, A } = await circle();
      const r = revokeMachine(ACCT, A, 'B', 0, NOW);
      await cloud.as('A').revokeMachine('B', r); // A is trusted: state changes
      await cloud.as('A').revokeMachine('B', r);
      expect(cloud.lastRevokeResult).toEqual({ recorded: false, duplicate: true, stateChanged: false });
      for (let i = 1; i < 3; i++) await cloud.as('A').revokeMachine('B', revokeMachine(ACCT, A, 'B', i, `2026-12-02T06:0${i}:00.000Z`));
      await expect(cloud.as('A').revokeMachine('B', revokeMachine(ACCT, A, 'B', 9, '2026-12-02T06:09:00.000Z'))).rejects.toMatchObject({ status: 409, code: 'too_many_revocations' });
      await expect(cloud.as('nobody').revokeMachine('B', revokeMachine(ACCT, G, 'B', 0, NOW))).rejects.toMatchObject({ status: 403, code: 'not_registered' });
    });

    it('the first machine is removed only by itself; a record for another poster\'s wrong name is refused', async () => {
      const { cloud, G, A } = await circle();
      await cloud.as('A').revokeMachine('G', revokeMachine(ACCT, A, 'G', 0, NOW));
      expect(cloud.machines.get('G')?.state).toBe('trusted');
      await cloud.as('G').revokeMachine('G', revokeMachine(ACCT, G, 'G', 0, NOW));
      expect(cloud.machines.get('G')?.state).toBe('revoked');
      await expect(cloud.as('A').revokeMachine('B', revokeMachine(ACCT, G, 'B', 0, NOW))).rejects.toMatchObject({ status: 400, code: 'bad_revocation' });
    });
  });
});
