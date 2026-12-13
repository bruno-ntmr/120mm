import {t} from './i18n.mjs';
import {UUID as OMRON_UUID, synchronize as synchronizeOmron, bounded} from './protocol.mjs';
import {observe as observeOmron} from './live.mjs';
import {YE630CR_UUID, synchronizeYe630cr, observeYe630cr} from './ye630cr.mjs';

export const REQUEST_DEVICE_OPTIONS = {
  filters: [
    {services: [OMRON_UUID.service]},
    {services: [YE630CR_UUID.service]}
  ],
  optionalServices: [
    OMRON_UUID.service,
    YE630CR_UUID.service,
    OMRON_UUID.info,
    YE630CR_UUID.battery
  ]
};

export function deviceBadge(device) {
  if (!device) return t('Не подключён');
  if (/YE630CR/i.test(device.name || '')) return 'YE630CR';
  return 'X1-G';
}

async function detectDeviceModel(device, {signal, timeout = 20000} = {}) {
  let aborted = false;
  const onAbort = () => { aborted = true; };
  signal?.addEventListener('abort', onAbort, {once: true});

  try {
    if (signal?.aborted) throw new DOMException(t('Наблюдение остановлено'), 'AbortError');
    const connecting = device.gatt.connect();
    connecting.then(() => { if (aborted || signal?.aborted) device.gatt.disconnect(); }, () => {});
    const server = await bounded(connecting, timeout);
    if (signal?.aborted) {
      device.gatt.disconnect();
      throw new DOMException(t('Наблюдение остановлено'), 'AbortError');
    }
    const info = await bounded(server.getPrimaryService(OMRON_UUID.info), timeout);
    const char = await bounded(info.getCharacteristic('model_number_string'), timeout);
    const bytes = await bounded(char.readValue(), timeout);
    const model = new TextDecoder().decode(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)).replace(/\0+$/, '');
    if (model === 'X1-G') return 'x1g';
    if (model === 'YE630CR') return 'ye630cr';
    device.gatt.disconnect();
    throw Error(t('Неподдерживаемая модель или прошивка'));
  } finally {
    aborted = true;
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function synchronizeDevice(device, options = {}) {
  const kind = await detectDeviceModel(device, {timeout: options.timeout ?? 20000});
  if (kind === 'ye630cr') return synchronizeYe630cr(device, options);
  return synchronizeOmron(device, options);
}

export async function observeDevice(device, options = {}) {
  options?.onState?.('connecting');
  let kind;
  try {
    kind = await detectDeviceModel(device, {signal: options?.signal, timeout: options?.timeout ?? 20000});
  } catch (e) {
    if (options?.signal?.aborted || e?.name === 'AbortError') return;
    throw e;
  }
  if (options?.signal?.aborted) return;
  if (kind === 'ye630cr') return observeYe630cr(device, options);
  return observeOmron(device, options);
}
