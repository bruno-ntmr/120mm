import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  YE630CR_UUID,
  decodeSfloat,
  decodeBpsMeasurement,
  decodeIntermediateCuff,
  decodeRacp,
  synchronizeYe630cr,
  observeYe630cr
} from '../dist/ye630cr.mjs';
import {REQUEST_DEVICE_OPTIONS, deviceBadge, synchronizeDevice, observeDevice} from '../dist/devices.mjs';
import {UUID as OMRON_UUID, hex, unhex} from '../dist/protocol.mjs';
import {Journal, importHistory} from '../dist/store.mjs';
import {t} from '../dist/i18n.mjs';

const makeBpsPacket = ({
  flags = 0x1e,
  sys = 120,
  dia = 80,
  map = 93,
  year = 2026,
  month = 5,
  day = 15,
  hour = 9,
  minute = 30,
  second = 0,
  pulse = 72,
  user = 0,
  status = 0
} = {}) => {
  const bytes = [
    flags,
    sys & 0xff, (sys >> 8) & 0xff,
    dia & 0xff, (dia >> 8) & 0xff,
    map & 0xff, (map >> 8) & 0xff
  ];
  if (flags & 0x02) bytes.push(year & 0xff, (year >> 8) & 0xff, month, day, hour, minute, second);
  if (flags & 0x04) bytes.push(pulse & 0xff, (pulse >> 8) & 0xff);
  if (flags & 0x08) bytes.push(user & 0xff);
  if (flags & 0x10) bytes.push(status & 0xff, (status >> 8) & 0xff);
  return Uint8Array.from(bytes);
};

class MockChar extends EventTarget {
  constructor(value = null) {
    super();
    this._value = value;
  }
  async readValue() {
    return new DataView(this._value.buffer, this._value.byteOffset, this._value.byteLength);
  }
  async startNotifications() {}
  send(bytes) {
    this.value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.dispatchEvent(new Event('characteristicvaluechanged'));
  }
}

function createYeMock({
  model = 'YE630CR',
  manufacturer = 'Yuwell',
  firmware = '1.0-synth',
  battery = 85,
  records = [],
  sendDrainTrailing = true
} = {}) {
  const calls = [];
  const racp = new MockChar();
  const meas = new MockChar();
  const cuff = new MockChar();
  const batChar = new MockChar(Uint8Array.from([battery]));
  const device = new EventTarget();
  device.name = 'Yuwell BP-YE630CR';
  device.id = 'synth-ye630cr';

  racp.writeValueWithResponse = async payload => {
    const bytes = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
    calls.push(['writeRacp', hex(bytes)]);
    assert.notEqual(bytes[0], 0x02, 'RACP delete must never be sent');
    if (bytes[0] === 0x04 && bytes[1] === 0x01) {
      racp.send(Uint8Array.from([0x05, 0x00, records.length & 0xff, (records.length >> 8) & 0xff]));
      if (sendDrainTrailing) racp.send(Uint8Array.from([0x06, 0x00, 0x01, 0x01]));
    } else if (bytes[0] === 0x01 && bytes[1] === 0x01) {
      for (const r of records) meas.send(r);
      racp.send(Uint8Array.from([0x06, 0x00, 0x01, records.length ? 0x01 : 0x06]));
    }
  };

  const infoChars = {
    model_number_string: new MockChar(new TextEncoder().encode(model)),
    manufacturer_name_string: new MockChar(new TextEncoder().encode(manufacturer)),
    firmware_revision_string: new MockChar(new TextEncoder().encode(firmware))
  };
  const infoSvc = {async getCharacteristic(id) { return infoChars[id]; }};
  const batSvc = {async getCharacteristic(id) {
    assert.equal(id, YE630CR_UUID.batteryLevel);
    return batChar;
  }};
  const bpSvc = {async getCharacteristic(id) {
    return {
      [YE630CR_UUID.racp]: racp,
      [YE630CR_UUID.measurement]: meas,
      [YE630CR_UUID.cuff]: cuff
    }[id];
  }};

  device.gatt = {
    connected: false,
    async connect() {
      calls.push(['connect']);
      this.connected = true;
      return {
        async getPrimaryService(id) {
          if (id === YE630CR_UUID.info) return infoSvc;
          if (id === YE630CR_UUID.battery) return batSvc;
          if (id === YE630CR_UUID.service) return bpSvc;
          throw Error('Unknown service: ' + id);
        }
      };
    },
    disconnect() {
      this.connected = false;
      calls.push(['disconnect']);
    }
  };

  return {device, racp, meas, cuff, batChar, calls};
}

test('decodeSfloat handles integers, negative exponents, and special values', () => {
  assert.equal(decodeSfloat(0x0078), 120);
  assert.equal(decodeSfloat(0xf07b), 12.3);
  assert.equal(decodeSfloat(0xe4d2), 12.34);
  for (const special of [0x07ff, 0x0800, 0x07fe, 0x0802, 0x0801]) {
    assert.equal(decodeSfloat(special), null);
  }
});

test('decodeBpsMeasurement parses mmHg, kPa, flags, optional fields, and rejects corrupt lengths', () => {
  const rec = decodeBpsMeasurement(makeBpsPacket({
    sys: 124, dia: 78, map: 93, pulse: 68, status: 0x0007
  }), 2);
  assert.equal(rec.protocol, 'ye630cr');
  assert.equal(rec.systolic, 124);
  assert.equal(rec.diastolic, 78);
  assert.equal(rec.pulse, 68);
  assert.equal(rec.sequence, 2);
  assert.equal(rec.timestamp, '2026-05-15T09:30:00');
  assert.equal(rec.time_status, 'device_local_time_unverified');
  assert.deepEqual(rec.flags, {irregular_pulse: true, body_movement: true, cuff_fit_raw: 1});

  // kPa: 16.0 kPa (160 * 10^-1 => exp=-1 -> 0xF, mantissa=160=0x0A0 -> 0xF0A0) ~ 120 mmHg
  const kpaBytes = makeBpsPacket({flags: 0x01, sys: 0xf0a0, dia: 0xf06b, map: 0xf07d});
  const kpa = decodeBpsMeasurement(kpaBytes, 0);
  assert.equal(kpa.systolic, 120);
  assert.equal(kpa.diastolic, 80);
  assert.equal(kpa.timestamp, null);
  assert.equal(kpa.time_status, 'invalid_or_unset');

  // Invalid calendar month (13) produces invalid_or_unset
  const badDate = decodeBpsMeasurement(makeBpsPacket({month: 13}));
  assert.equal(badDate.timestamp, null);
  assert.equal(badDate.time_status, 'invalid_or_unset');

  // Truncated/wrong length rejected
  assert.throws(() => decodeBpsMeasurement(Uint8Array.from([0x1e, 0x78, 0x00, 0x50, 0x00, 0x5d, 0x00])));
  assert.throws(() => decodeBpsMeasurement(Uint8Array.from([0x00, 0x78, 0x00])));
});

test('decodeIntermediateCuff and decodeRacp decode valid and invalid frames', () => {
  const measuring = decodeIntermediateCuff(makeBpsPacket({flags: 0x1e, sys: 95, dia: 0x07ff, map: 0x07ff, pulse: 0x07ff, status: 0x0010}));
  assert.deepEqual(measuring, {hex: measuring.hex, kind: 'measuring', cuff_pressure: 95});

  const kpaCuff = decodeIntermediateCuff(makeBpsPacket({flags: 0x01, sys: 0xf064, dia: 0x07ff, map: 0x07ff}));
  assert.equal(kpaCuff.cuff_pressure, 75);

  const nanCuff = decodeIntermediateCuff(makeBpsPacket({flags: 0x00, sys: 0x07ff, dia: 0x07ff, map: 0x07ff}));
  assert.equal(nanCuff.kind, 'unknown');

  assert.throws(() => decodeIntermediateCuff(Uint8Array.from([0x1e, 0x00])));

  assert.deepEqual(decodeRacp(Uint8Array.from([0x05, 0x00, 0x32, 0x00])), {kind: 'count', count: 50});
  assert.deepEqual(decodeRacp(Uint8Array.from([0x06, 0x00, 0x01, 0x01])), {kind: 'response', requestOp: 1, status: 1});
  assert.deepEqual(decodeRacp(Uint8Array.from([0x09, 0x00, 0x00, 0x00])), {kind: 'unknown', op: 9});
  assert.throws(() => decodeRacp(Uint8Array.from([0x05, 0x00])));
});

test('synchronizeYe630cr performs full sync, drains 04 01 trailing response, supports incremental stop and empty memory', async () => {
  const r1 = makeBpsPacket({sys: 122, dia: 81, pulse: 74, day: 16});
  const r2 = makeBpsPacket({sys: 118, dia: 77, pulse: 70, day: 15});
  const fullMock = createYeMock({records: [r1, r2], battery: 82});
  const saves = [];
  const full = await synchronizeYe630cr(fullMock.device, {
    save: s => saves.push(structuredClone(s)),
    subscribeDelayMs: 0,
    drainMs: 50
  });

  assert.equal(saves.length, 1);
  assert.equal(saves[0].protocol, 'ye630cr');
  assert.equal(saves[0].slots.length, 2);
  assert.equal(saves[0].slots[0].systolic, 122);
  assert.equal(full.battery_percent, 82);
  assert.deepEqual(full.checkpoint, {protocol: 'ye630cr', latestHex: hex(r1), count: 2});
  assert.deepEqual(
    fullMock.calls.filter(c => c[0] === 'writeRacp'),
    [['writeRacp', '0401'], ['writeRacp', '0101']]
  );
  assert.equal(fullMock.calls.at(-1)[0], 'disconnect');

  // Incremental sync with previous checkpoint skips 04 01 and stops early at checkpoint
  const rNew = makeBpsPacket({sys: 126, dia: 84, pulse: 76, day: 17});
  const incMock = createYeMock({records: [rNew, r1, r2]});
  const incSaves = [];
  const inc = await synchronizeYe630cr(incMock.device, {
    previous: full.checkpoint,
    save: s => incSaves.push(structuredClone(s)),
    subscribeDelayMs: 0,
    drainMs: 10
  });
  assert.equal(incSaves[0].slots.length, 1);
  assert.equal(incSaves[0].slots[0].systolic, 126);
  assert.equal(inc.checkpoint.latestHex, hex(rNew));
  assert.equal(inc.battery_percent, null);
  assert.deepEqual(incMock.calls.filter(c => c[0] === 'writeRacp'), [['writeRacp', '0101'], ['writeRacp', '0300']]);

  // No new records stops immediately with 0 saved slots while keeping checkpoint
  const sameMock = createYeMock({records: [rNew, r1, r2]});
  const sameSaves = [];
  const same = await synchronizeYe630cr(sameMock.device, {
    previous: inc.checkpoint,
    save: s => sameSaves.push(structuredClone(s)),
    subscribeDelayMs: 0,
    drainMs: 10
  });
  assert.equal(sameSaves[0].slots.length, 0);
  assert.equal(same.checkpoint.latestHex, hex(rNew));
  assert.deepEqual(sameMock.calls.filter(c => c[0] === 'writeRacp'), [['writeRacp', '0101'], ['writeRacp', '0300']]);

  // Reconnect / reload with previous=null and knownHexes skips 04 01 and stops on first known record
  const knownSet = new Set([hex(rNew), hex(r1), hex(r2)]);
  const reconnectSameMock = createYeMock({records: [rNew, r1, r2]});
  const reconnectSameSaves = [];
  const reconnectSame = await synchronizeYe630cr(reconnectSameMock.device, {
    previous: null,
    knownHexes: knownSet,
    save: s => reconnectSameSaves.push(structuredClone(s)),
    subscribeDelayMs: 0,
    drainMs: 10
  });
  assert.equal(reconnectSameSaves[0].slots.length, 0);
  assert.equal(reconnectSame.checkpoint.latestHex, hex(rNew));
  assert.deepEqual(reconnectSameMock.calls.filter(c => c[0] === 'writeRacp'), [['writeRacp', '0101'], ['writeRacp', '0300']]);

  const rNewer = makeBpsPacket({sys: 129, dia: 85, pulse: 78, day: 18});
  const reconnectOneNewMock = createYeMock({records: [rNewer, rNew, r1, r2]});
  const reconnectOneNewSaves = [];
  const reconnectOneNew = await synchronizeYe630cr(reconnectOneNewMock.device, {
    previous: null,
    knownHexes: knownSet,
    save: s => reconnectOneNewSaves.push(structuredClone(s)),
    subscribeDelayMs: 0,
    drainMs: 10
  });
  assert.equal(reconnectOneNewSaves[0].slots.length, 1);
  assert.equal(reconnectOneNewSaves[0].slots[0].systolic, 129);
  assert.equal(reconnectOneNew.checkpoint.latestHex, hex(rNewer));
  assert.deepEqual(reconnectOneNewMock.calls.filter(c => c[0] === 'writeRacp'), [['writeRacp', '0101'], ['writeRacp', '0300']]);

  // Incremental sync when device memory was cleared (01 01 returns No Records Found) resolves cleanly
  const incEmptyMock = createYeMock({records: []});
  const incEmptySaves = [];
  const incEmpty = await synchronizeYe630cr(incEmptyMock.device, {
    previous: null,
    knownHexes: knownSet,
    save: s => incEmptySaves.push(structuredClone(s)),
    subscribeDelayMs: 0,
    drainMs: 10
  });
  assert.equal(incEmptySaves[0].slots.length, 0);
  assert.deepEqual(incEmpty.checkpoint, {protocol: 'ye630cr', latestHex: null, count: 0});
  assert.deepEqual(incEmptyMock.calls.filter(c => c[0] === 'writeRacp'), [['writeRacp', '0101']]);

  // Empty memory on initial sync (count = 0) skips 01 01
  const emptyMock = createYeMock({records: []});
  const empty = await synchronizeYe630cr(emptyMock.device, {
    save: () => {},
    subscribeDelayMs: 0,
    drainMs: 10
  });
  assert.deepEqual(empty.slots, []);
  assert.deepEqual(emptyMock.calls.filter(c => c[0] === 'writeRacp'), [['writeRacp', '0401']]);

  // Unsupported model/manufacturer rejected
  const badMock = createYeMock({model: 'OTHER', manufacturer: 'Other'});
  await assert.rejects(
    synchronizeYe630cr(badMock.device, {save: () => {}, subscribeDelayMs: 0}),
    e => e.message.includes(t('Неподдерживаемая модель или прошивка'))
  );
});

test('observeYe630cr emits battery, measuring, result, avoids idle stale, detects stalled measuring, and aborts cleanly', async () => {
  const m = createYeMock({battery: 76});
  const controller = new AbortController();
  const events = [];
  const states = [];

  let ready;
  const started = new Promise(r => ready = r);
  const run = observeYe630cr(m.device, {
    signal: controller.signal,
    onEvent: e => events.push(e),
    onState: s => { states.push(s); if (s === 'waiting') ready(); },
    staleMs: 25,
    tickMs: 5,
    subscribeDelayMs: 0
  });

  // Wait for battery + subscriptions, ensure idle does NOT trigger stale
  await new Promise(r => setTimeout(r, 50));
  assert.ok(!states.includes('stale'));
  assert.deepEqual(events[0], {kind: 'battery', battery_percent: 76, hex: '4c'});

  m.batChar.send(Uint8Array.from([75]));
  m.cuff.send(makeBpsPacket({flags: 0x1e, sys: 92, dia: 0x07ff, map: 0x07ff, pulse: 0x07ff}));
  // Stalled while measuring -> stale
  await new Promise(r => setTimeout(r, 45));
  assert.ok(states.includes('stale'));

  m.meas.send(makeBpsPacket({sys: 119, dia: 79, pulse: 69}));
  assert.deepEqual(events.at(-1), {
    kind: 'result',
    systolic: 119,
    diastolic: 79,
    pulse: 69,
    hex: events.at(-1).hex
  });

  controller.abort();
  await run;
  assert.equal(m.device.gatt.connected, false);
  const countBefore = events.length;
  m.cuff.send(makeBpsPacket({flags: 0x1e, sys: 80, dia: 0x07ff, map: 0x07ff, pulse: 0x07ff}));
  assert.equal(events.length, countBefore);
  assert.ok(ready);
});

test('devices.mjs exposes both filters, dispatches X1-G and YE630CR, and preserves X1-G firmware guard', async () => {
  assert.deepEqual(REQUEST_DEVICE_OPTIONS.filters, [
    {services: [OMRON_UUID.service]},
    {services: [YE630CR_UUID.service]}
  ]);
  assert.equal(deviceBadge(null), t('Не подключён'));
  assert.equal(deviceBadge({name: 'Yuwell BP-YE630CR'}), 'YE630CR');
  assert.equal(deviceBadge({name: 'X1-G'}), 'X1-G');

  // X1-G with wrong firmware still hits X1-G protocol guard
  const wrongFwX1g = new EventTarget();
  wrongFwX1g.name = 'X1-G';
  wrongFwX1g.gatt = {
    async connect() {
      return {
        async getPrimaryService(id) {
          assert.equal(id, OMRON_UUID.info);
          return {
            async getCharacteristic(cid) {
              return {async readValue() { return new TextEncoder().encode(cid === 'model_number_string' ? 'X1-G' : 'OTHER.FW'); }};
            }
          };
        }
      };
    },
    disconnect() {}
  };
  await assert.rejects(
    synchronizeDevice(wrongFwX1g, {save: () => {}, saveBackup: () => {}}),
    e => e.message.includes(t('Поддерживается только X1-G с прошивкой SI.W03.01.00'))
  );

  // YE630CR dispatches cleanly
  const ye = createYeMock({records: [makeBpsPacket({sys: 121, dia: 79, pulse: 71})]});
  const saved = [];
  await synchronizeDevice(ye.device, {save: s => saved.push(s), subscribeDelayMs: 0, drainMs: 5});
  assert.equal(saved[0].slots[0].systolic, 121);

  // Unknown model rejected
  const unknown = createYeMock({model: 'Z999'});
  await assert.rejects(
    observeDevice(unknown.device, {}),
    e => e.message.includes(t('Неподдерживаемая модель или прошивка'))
  );
});

test('store.mjs saves, deduplicates, exports and reloads synthetic YE630CR and X1-G records together', () => {
  let raw = null;
  const storage = {getItem: () => raw, setItem: (_, v) => { raw = v; }};
  const j = new Journal(storage);

  const omronHex = '5f50461a20043f3080000a000000';
  const yeHex = hex(makeBpsPacket({sys: 125, dia: 82, pulse: 73, status: 0x0004}));

  assert.equal(j.save({device: 'X1-G', slots: [{hex: omronHex}]}), 1);
  assert.equal(j.save({device: 'Yuwell BP-YE630CR', protocol: 'ye630cr', slots: [{hex: yeHex}]}), 1);
  assert.equal(j.save({device: 'Yuwell BP-YE630CR', protocol: 'ye630cr', slots: [{hex: yeHex}]}), 0);

  const reloaded = new Journal(storage);
  assert.equal(reloaded.state.records.length, 2);
  const yeRec = reloaded.state.records.find(r => r.device === 'Yuwell BP-YE630CR');
  assert.equal(yeRec.systolic, 125);
  assert.equal(yeRec.diastolic, 82);
  assert.equal(yeRec.pulse, 73);
  assert.equal(yeRec.flags.irregular_pulse, true);
  assert.equal(yeRec.protocol, 'ye630cr');

  const exported = JSON.parse(raw);
  const imported = importHistory(new Journal({getItem: () => null, setItem: () => {}}).state, exported);
  assert.equal(imported.added, 2);

  // Corrupt YE630CR hex is rejected atomically
  const before = JSON.stringify(reloaded.state);
  assert.throws(() => importHistory(reloaded.state, {
    ...exported,
    records: [...exported.records, {device: 'Yuwell BP-YE630CR', protocol: 'ye630cr', hex: '1e7800'}]
  }));
  assert.equal(JSON.stringify(reloaded.state), before);
});
