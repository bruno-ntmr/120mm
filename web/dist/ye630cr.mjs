import {t} from './i18n.mjs';
import {hex,bounded,delay} from './protocol.mjs';

export const YE630CR_UUID = {
  service: '00001810-0000-1000-8000-00805f9b34fb',
  info: '0000180a-0000-1000-8000-00805f9b34fb',
  battery: '0000180f-0000-1000-8000-00805f9b34fb',
  measurement: '00002a35-0000-1000-8000-00805f9b34fb',
  cuff: '00002a36-0000-1000-8000-00805f9b34fb',
  racp: '00002a52-0000-1000-8000-00805f9b34fb',
  batteryLevel: '00002a19-0000-1000-8000-00805f9b34fb'
};

const SPECIAL_SFLOAT = new Set([0x07FF, 0x0800, 0x07FE, 0x0802, 0x0801]);
const KPA_TO_MMHG = 7.50062;
const toBytes = dv => new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);

export function decodeSfloat(raw16) {
  if (SPECIAL_SFLOAT.has(raw16)) return null;
  let m = raw16 & 0x0FFF;
  if (m >= 0x0800) m -= 0x1000;
  let e = (raw16 >> 12) & 0x0F;
  if (e >= 8) e -= 16;
  return Number((m * 10 ** e).toFixed(Math.max(0, -e)));
}

const u16 = (raw, off) => raw[off] | (raw[off + 1] << 8);

function decodePressure(raw, off, kpa) {
  const value = decodeSfloat(u16(raw, off));
  if (value === null || !Number.isFinite(value)) return null;
  return Math.round(kpa ? value * KPA_TO_MMHG : value);
}

export function decodeBpsMeasurement(raw, slot = 0) {
  if (!(raw instanceof Uint8Array) || raw.length < 7) throw Error(t('Некорректная запись в файле'));
  const flags = raw[0];
  const kpa = !!(flags & 0x01);
  const hasTimestamp = !!(flags & 0x02);
  const hasPulse = !!(flags & 0x04);
  const hasUserId = !!(flags & 0x08);
  const hasStatus = !!(flags & 0x10);
  const expected = 7 + (hasTimestamp ? 7 : 0) + (hasPulse ? 2 : 0) + (hasUserId ? 1 : 0) + (hasStatus ? 2 : 0);
  if (raw.length !== expected) throw Error(t('Некорректная запись в файле'));

  const systolic = decodePressure(raw, 1, kpa);
  const diastolic = decodePressure(raw, 3, kpa);
  if (systolic === null || diastolic === null) throw Error(t('Некорректная запись в файле'));

  let off = 7;
  let timestamp_fields = null;
  let timestamp = null;
  let time_status = 'invalid_or_unset';
  if (hasTimestamp) {
    const p = {
      year: u16(raw, off),
      month: raw[off + 2],
      day: raw[off + 3],
      hour: raw[off + 4],
      minute: raw[off + 5],
      second: raw[off + 6]
    };
    off += 7;
    timestamp_fields = p;
    const d = new Date(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const valid = p.year >= 2000 && d.getFullYear() === p.year && d.getMonth() + 1 === p.month &&
      d.getDate() === p.day && d.getHours() === p.hour && d.getMinutes() === p.minute && d.getSeconds() === p.second;
    const z = n => String(n).padStart(2, '0');
    if (valid) {
      timestamp = `${p.year}-${z(p.month)}-${z(p.day)}T${z(p.hour)}:${z(p.minute)}:${z(p.second)}`;
      time_status = 'device_local_time_unverified';
    }
  }

  let pulse = null;
  if (hasPulse) {
    const p = decodeSfloat(u16(raw, off));
    pulse = p === null ? null : Math.round(p);
    off += 2;
  }

  if (hasUserId) off += 1;

  let parsedFlags = {irregular_pulse: false, body_movement: false, cuff_fit_raw: 0};
  if (hasStatus) {
    const status = u16(raw, off);
    parsedFlags = {
      irregular_pulse: !!(status & 0x0004),
      body_movement: !!(status & 0x0001),
      cuff_fit_raw: (status >> 1) & 1
    };
  }

  return {
    slot,
    hex: hex(raw),
    protocol: 'ye630cr',
    empty: false,
    systolic,
    diastolic,
    pulse: pulse ?? 0,
    sequence: slot,
    flags: parsedFlags,
    consecutive_measurement_count: 0,
    timestamp_fields,
    timestamp,
    time_status
  };
}

export function decodeIntermediateCuff(raw) {
  if (!(raw instanceof Uint8Array) || raw.length < 7) throw Error(t('Повреждён пакет наблюдения'));
  const cuff = decodePressure(raw, 1, !!(raw[0] & 0x01));
  if (cuff === null) return {hex: hex(raw), kind: 'unknown'};
  return {hex: hex(raw), kind: 'measuring', cuff_pressure: cuff};
}

export function decodeRacp(raw) {
  if (!(raw instanceof Uint8Array) || raw.length < 4) throw Error(t('Повреждённый ответ тонометра'));
  const op = raw[0];
  if (op === 0x05) return {kind: 'count', count: u16(raw, 2)};
  if (op === 0x06) return {kind: 'response', requestOp: raw[2], status: raw[3]};
  return {kind: 'unknown', op};
}

async function readText(info, id, timeout) {
  const c = await bounded(info.getCharacteristic(id), timeout);
  return new TextDecoder().decode(toBytes(await bounded(c.readValue(), timeout))).replace(/\0+$/, '');
}

async function verifyYe630cr(server, timeout, log, {readFirmware = true} = {}) {
  const info = await bounded(server.getPrimaryService(YE630CR_UUID.info), timeout);
  const model = await readText(info, 'model_number_string', timeout);
  const manufacturer = await readText(info, 'manufacturer_name_string', timeout);
  let firmware = '';
  if (readFirmware) {
    try { firmware = await readText(info, 'firmware_revision_string', timeout); } catch {}
  }
  log(`YE630CR info: manufacturer=${manufacturer}, model=${model}${firmware ? `, fw=${firmware}` : ''}`);
  if (model !== 'YE630CR' || manufacturer !== 'Yuwell') throw Error(t('Неподдерживаемая модель или прошивка'));
}

async function readBatteryBestEffort(server, timeout) {
  try {
    const svc = await bounded(server.getPrimaryService(YE630CR_UUID.battery), timeout);
    const c = await bounded(svc.getCharacteristic(YE630CR_UUID.batteryLevel), timeout);
    const bytes = toBytes(await bounded(c.readValue(), timeout));
    if (bytes.length >= 1 && bytes[0] <= 100) return bytes[0];
  } catch {}
  return null;
}

async function writeRacp(racp, bytes, timeout) {
  const payload = new Uint8Array(bytes);
  if (typeof racp.writeValueWithResponse === 'function') {
    await bounded(racp.writeValueWithResponse(payload), timeout);
  } else {
    await bounded(racp.writeValue(payload), timeout);
  }
}

export async function synchronizeYe630cr(
  device,
  {save, progress = () => {}, log = () => {}, previous = null, knownHexes = null, timeout = 10000, subscribeDelayMs = 80, drainMs = 1500} = {}
) {
  let aborted = false;
  let onRacp = null;
  let onMeas = null;
  let racp = null;
  let meas = null;
  let failActive = null;

  const stopHex = previous?.protocol === 'ye630cr' && typeof previous.latestHex === 'string' ? previous.latestHex : null;
  const known = knownHexes instanceof Set && knownHexes.size > 0 ? knownHexes : null;
  const incremental = Boolean(stopHex || known);

  const onDisconnect = () => failActive?.(Error(t('Bluetooth-соединение прервано')));
  device.addEventListener('gattserverdisconnected', onDisconnect);

  try {
    progress(t('Подключение к тонометру…'), 0);
    const connecting = device.gatt.connect();
    connecting.then(() => { if (aborted) device.gatt.disconnect(); }, () => {});
    const server = await bounded(connecting, 20000);

    await verifyYe630cr(server, timeout, log, {readFirmware: !incremental});
    const batteryPercent = incremental ? null : await readBatteryBestEffort(server, timeout);
    if (batteryPercent !== null) log(`Battery: ${batteryPercent}%`);

    progress(t('Сервис давления BLE'), 5);
    const service = await bounded(server.getPrimaryService(YE630CR_UUID.service), timeout);
    racp = await bounded(service.getCharacteristic(YE630CR_UUID.racp), timeout);
    meas = await bounded(service.getCharacteristic(YE630CR_UUID.measurement), timeout);

    let racpHandler = () => {};
    let measHandler = () => {};
    onRacp = e => racpHandler(toBytes(e.target.value));
    onMeas = e => measHandler(toBytes(e.target.value));

    racp.addEventListener('characteristicvaluechanged', onRacp);
    await bounded(racp.startNotifications(), timeout);
    if (subscribeDelayMs > 0) await delay(subscribeDelayMs);

    meas.addEventListener('characteristicvaluechanged', onMeas);
    await bounded(meas.startNotifications(), timeout);
    if (subscribeDelayMs > 0) await delay(subscribeDelayMs);

    // Step A: query record count (read-only 04 01) on initial full sync only.
    let count = null;
    if (!incremental) {
      let drainDone = false;
      count = await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) { settled = true; reject(Error(t('Тайм-аут ответа тонометра'))); }
        }, timeout);
        failActive = err => {
          if (!settled) { settled = true; clearTimeout(timer); reject(err); }
        };
        racpHandler = bytes => {
          log('RX 2A52 ' + hex(bytes));
          let msg;
          try { msg = decodeRacp(bytes); } catch (e) { failActive(e); return; }
          if (msg.kind === 'count' && !settled) {
            settled = true;
            clearTimeout(timer);
            resolve(msg.count);
          } else if (msg.kind === 'response') {
            drainDone = true;
            if (msg.status !== 1 && msg.status !== 6) {
              failActive(Error(t('Тонометр отклонил команду: ') + hex(bytes)));
            }
          }
        };
        log('TX 2A52 0401');
        writeRacp(racp, [0x04, 0x01], timeout).catch(err => failActive(err));
      });

      log(`YE630CR stored records: ${count}`);

      if (drainMs > 0 && !drainDone) {
        await new Promise((resolve, reject) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (!settled) { settled = true; resolve(); }
          }, drainMs);
          failActive = err => {
            if (!settled) { settled = true; clearTimeout(timer); reject(err); }
          };
          racpHandler = bytes => {
            if (settled) return;
            log('RX 2A52 (drain) ' + hex(bytes));
            let msg;
            try { msg = decodeRacp(bytes); } catch (e) { failActive(e); return; }
            if (msg.kind === 'response') {
              settled = true;
              clearTimeout(timer);
              resolve();
            }
          };
        });
      }
    }

    // Step B: stream stored records newest-first (read-only 01 01), stopping early on known record.
    const records = [];
    let stoppedEarly = false;
    let matchedHex = null;

    if (count === null || count > 0) {
      await new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;
        const finish = (err = null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          failActive = null;
          if (err) reject(err);
          else resolve();
        };
        const armTimer = () => {
          clearTimeout(timer);
          timer = setTimeout(() => finish(Error(t('Тайм-аут ответа тонометра'))), timeout);
        };
        failActive = finish;
        armTimer();

        measHandler = bytes => {
          if (settled) return;
          armTimer();
          log('RX 2A35 ' + hex(bytes));
          let rec;
          try { rec = decodeBpsMeasurement(bytes, records.length); } catch (e) { finish(e); return; }
          if ((stopHex && rec.hex === stopHex) || known?.has(rec.hex)) {
            stoppedEarly = true;
            matchedHex = rec.hex;
            log('YE630CR incremental sync reached known record');
            finish();
            return;
          }
          records.push(rec);
          const pct = count ? 10 + 80 * Math.min(records.length / count, 1) : Math.min(85, 15 + records.length * 10);
          progress(t('Чтение памяти…'), pct);
        };

        racpHandler = bytes => {
          if (settled) return;
          log('RX 2A52 ' + hex(bytes));
          let msg;
          try { msg = decodeRacp(bytes); } catch (e) { finish(e); return; }
          if (msg.kind === 'response') {
            if (msg.status === 1 || msg.status === 6) finish();
            else finish(Error(t('Тонометр отклонил команду: ') + hex(bytes)));
          }
        };

        log('TX 2A52 0101');
        writeRacp(racp, [0x01, 0x01], timeout).catch(finish);
      });
    }

    if (stoppedEarly && racp) {
      log('TX 2A52 0300');
      try { await writeRacp(racp, [0x03, 0x00], Math.min(timeout, 1500)); } catch {}
    }

    log(`YE630CR sync summary: incremental=${incremental} received=${records.length} stoppedEarly=${stoppedEarly} count=${count ?? 'skipped'}`);
    console.info?.('[120mm] YE630CR sync:', {incremental, received: records.length, stoppedEarly, count});

    const data = {
      device: device.name || 'Yuwell BP-YE630CR',
      protocol: 'ye630cr',
      slots: records,
      read_at: new Date().toISOString()
    };

    progress(t('Сохранение истории…'), 95);
    await save(data);
    progress(t('Завершение передачи…'), 100);

    const checkpoint = records.length > 0
      ? {protocol: 'ye630cr', latestHex: records[0].hex, count: count ?? records.length}
      : stoppedEarly
        ? {protocol: 'ye630cr', latestHex: matchedHex || stopHex, count: count ?? previous?.count ?? 0}
        : {protocol: 'ye630cr', latestHex: null, count: 0};

    return {...data, battery_percent: batteryPercent, checkpoint};
  } finally {
    aborted = true;
    failActive = null;
    if (racp && onRacp) try { racp.removeEventListener('characteristicvaluechanged', onRacp); } catch {}
    if (meas && onMeas) try { meas.removeEventListener('characteristicvaluechanged', onMeas); } catch {}
    device.removeEventListener('gattserverdisconnected', onDisconnect);
    device.gatt.disconnect();
  }
}

export async function observeYe630cr(
  device,
  {signal, onEvent = () => {}, onState = () => {}, log = () => {}, staleMs = 10000, tickMs = 1000, timeout = 20000, subscribeDelayMs = 80} = {}
) {
  let finished = false;
  let stage = t('Bluetooth-соединение');
  let timer = null;
  let lastPacket = Date.now();
  let stale = false;
  let ready = false;
  let measuring = false;
  const listeners = [];

  let resolveDone;
  let rejectDone;
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  done.catch(() => {});

  const stop = () => resolveDone();
  const disconnected = () => rejectDone(Error(t('Связь с тонометром потеряна')));
  const step = p => Promise.race([
    bounded(p, timeout),
    done.then(() => { throw new DOMException(t('Наблюдение остановлено'), 'AbortError'); })
  ]);

  device.addEventListener('gattserverdisconnected', disconnected);
  signal?.addEventListener('abort', stop, {once: true});

  try {
    if (signal?.aborted) return;
    onState('connecting');
    log(t('Подключение к ') + (device.name || device.id));
    const connecting = device.gatt.connect();
    connecting.then(() => { if (finished) device.gatt.disconnect(); }, () => {});
    const server = await step(connecting);

    stage = t('Сервис сведений об устройстве');
    log(stage);
    const info = await step(server.getPrimaryService(YE630CR_UUID.info));
    const readInfoText = async id => {
      stage = t('Чтение ') + id;
      log(stage);
      const c = await step(info.getCharacteristic(id));
      const v = new TextDecoder().decode(toBytes(await step(c.readValue()))).replace(/\0+$/, '');
      log(`${id}: ${v}`);
      return v;
    };
    if (await readInfoText('model_number_string') !== 'YE630CR' ||
      await readInfoText('manufacturer_name_string') !== 'Yuwell') {
      throw Error(t('Неподдерживаемая модель или прошивка'));
    }

    // Best-effort battery read + subscription.
    try {
      const batSvc = await step(server.getPrimaryService(YE630CR_UUID.battery));
      const batChar = await step(batSvc.getCharacteristic(YE630CR_UUID.batteryLevel));
      const initial = toBytes(await step(batChar.readValue()));
      if (initial.length >= 1 && initial[0] <= 100) {
        ready = true;
        onEvent({kind: 'battery', battery_percent: initial[0], hex: hex(initial)});
      }
      const onBat = e => {
        if (finished) return;
        const b = toBytes(e.target.value);
        if (b.length >= 1 && b[0] <= 100) {
          ready = true;
          onEvent({kind: 'battery', battery_percent: b[0], hex: hex(b)});
        }
      };
      batChar.addEventListener('characteristicvaluechanged', onBat);
      listeners.push([batChar, onBat]);
      await step(batChar.startNotifications());
      if (subscribeDelayMs > 0) await step(delay(subscribeDelayMs));
    } catch (e) {
      if (signal?.aborted) throw e;
    }

    stage = t('Сервис давления BLE');
    log(stage);
    const service = await step(server.getPrimaryService(YE630CR_UUID.service));

    const cuffChar = await step(service.getCharacteristic(YE630CR_UUID.cuff));
    const onCuff = e => {
      if (finished) return;
      let packet;
      try { packet = decodeIntermediateCuff(toBytes(e.target.value)); }
      catch (err) { log(err.message); return; }
      if (packet.kind === 'unknown') { log(t('Неизвестный потоковый пакет ') + packet.hex); return; }
      lastPacket = Date.now();
      stale = false;
      ready = true;
      measuring = true;
      onEvent(packet);
    };
    cuffChar.addEventListener('characteristicvaluechanged', onCuff);
    listeners.push([cuffChar, onCuff]);
    stage = t('Подписка на поток');
    log(stage);
    await step(cuffChar.startNotifications());
    if (subscribeDelayMs > 0) await step(delay(subscribeDelayMs));

    const measChar = await step(service.getCharacteristic(YE630CR_UUID.measurement));
    const onMeas = e => {
      if (finished) return;
      let rec;
      try { rec = decodeBpsMeasurement(toBytes(e.target.value)); }
      catch (err) { log(err.message); return; }
      lastPacket = Date.now();
      stale = false;
      ready = true;
      measuring = false;
      onEvent({
        kind: 'result',
        systolic: rec.systolic,
        diastolic: rec.diastolic,
        pulse: rec.pulse,
        hex: rec.hex
      });
    };
    measChar.addEventListener('characteristicvaluechanged', onMeas);
    listeners.push([measChar, onMeas]);
    stage = t('Подписка ') + '2A35';
    log(stage);
    await step(measChar.startNotifications());

    stage = t('Приём уведомлений');
    log(stage);
    if (!ready) onState('waiting');
    lastPacket = Date.now();
    timer = setInterval(() => {
      if (measuring && !stale && Date.now() - lastPacket >= staleMs) {
        stale = true;
        onState('stale');
      }
    }, tickMs);
    await done;
  } catch (e) {
    if (!signal?.aborted) throw Error(`${stage}: ${e.name}: ${e.message}`, {cause: e});
  } finally {
    finished = true;
    clearInterval(timer);
    resolveDone();
    for (const [c, fn] of listeners) {
      try { c.removeEventListener('characteristicvaluechanged', fn); } catch {}
    }
    signal?.removeEventListener('abort', stop);
    device.removeEventListener('gattserverdisconnected', disconnected);
    device.gatt.disconnect();
  }
}
