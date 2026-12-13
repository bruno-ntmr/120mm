import {t,locale} from '../../web/dist/i18n.mjs';
// Only the GATT subset consumed by the shared, tested X1-G protocol.
const aliases={model_number_string:'00002a24-0000-1000-8000-00805f9b34fb',firmware_revision_string:'00002a26-0000-1000-8000-00805f9b34fb',manufacturer_name_string:'00002a29-0000-1000-8000-00805f9b34fb'};
const uuid=value=>aliases[value]||value.toLowerCase();
const view=value=>new DataView(value.buffer,value.byteOffset,value.byteLength);
const sleep=ms=>ms>0?new Promise(r=>setTimeout(r,ms)):Promise.resolve();
export function createBluetoothAdapter(ble,{storage,visible=()=>true,selectDevice=options=>ble.requestDevice(options),cooldownMs=500,settleMs=300}={}){
  const devices=new Map();let initialized=null;
  const initialize=()=>initialized??=(ble.initialize({androidNeverForLocation:true}).catch(e=>{initialized=null;throw e;}));
  class Characteristic extends EventTarget {
    constructor(device,service,id,epoch){super();Object.assign(this,{device,service,id,epoch});}
    check(){if(!this.device.gatt.connected||this.epoch!==this.device.epoch)throw Error(t('Bluetooth-соединение закрыто'));}
    async guard(fn){
      this.check();
      try{return await fn();}
      catch(e){if(this.device.gatt.connected&&this.epoch===this.device.epoch)this.device.needsCacheRefresh=true;throw e;}
    }
    readValue(){return this.guard(()=>ble.read(this.device.id,this.service,this.id));}
    writeValueWithResponse(value){return this.guard(()=>ble.write(this.device.id,this.service,this.id,view(value)));}
    writeValueWithoutResponse(value){return this.guard(()=>ble.writeWithoutResponse(this.device.id,this.service,this.id,view(value)));}
    async startNotifications(){
      await this.guard(()=>ble.startNotifications(this.device.id,this.service,this.id,value=>{
        if(!this.device.gatt.connected||this.epoch!==this.device.epoch)return;
        this.value=value;this.dispatchEvent(new Event('characteristicvaluechanged'));
      }));return this;
    }
  }
  class Device extends EventTarget {
    constructor(raw){
      super();this.id=raw.deviceId;this.name=raw.name||'X1-G';this.needsBond=!/ye630cr|yuwell/i.test(this.name);this.epoch=0;this.closing=Promise.resolve();this.connecting=null;
      this.connectingEpoch=0;this.lastClosedAt=0;this.needsCacheRefresh=false;
      this.gatt={connected:false,connect:()=>this.connect(),disconnect:()=>this.disconnect(),getPrimaryService:async id=>{
        if(!this.gatt.connected)throw Error(t('Bluetooth-соединение закрыто'));
        const epoch=this.epoch;
        return {getCharacteristic:async characteristic=>new Characteristic(this,uuid(id),uuid(characteristic),epoch)};
      }};
    }
    async safeDisconnect(){
      try{await ble.disconnect(this.id);}catch{}
      this.lastClosedAt=Date.now();
    }
    async connect(){
      if(this.connecting&&this.connectingEpoch===this.epoch)return this.connecting;
      const epoch=++this.epoch;
      this.connectingEpoch=epoch;
      const attempt=this.open(epoch);
      this.connecting=attempt;
      try{return await attempt;}finally{if(this.connecting===attempt)this.connecting=null;}
    }
    async cancel(){
      if(!this.connecting&&!this.gatt.connected){
        const p=this.closing.catch(()=>{}).then(()=>this.safeDisconnect());
        p.catch(()=>{});
        this.closing=p;
        await p;
      }
      throw Error(t('Подключение отменено'));
    }
    async open(epoch){
      await this.closing.catch(()=>{});await initialize();
      if(!visible())throw Error(t('Приложение свёрнуто'));
      if(this.epoch!==epoch)throw Error(t('Подключение отменено'));
      if(this.gatt.connected)return this.gatt;
      const wait=this.lastClosedAt?cooldownMs-(Date.now()-this.lastClosedAt):0;
      if(wait>0){
        await sleep(wait);
        if(!visible())throw Error(t('Приложение свёрнуто'));
        if(this.epoch!==epoch)throw Error(t('Подключение отменено'));
      }
      const onDisconnect=()=>{
        if(this.epoch!==epoch)return;
        this.gatt.connected=false;this.epoch++;this.lastClosedAt=Date.now();
        this.dispatchEvent(new Event('gattserverdisconnected'));
      };
      let retried=false;
      try{
        await ble.connect(this.id,onDisconnect,{timeout:15000});
      }catch(e){
        if(this.epoch!==epoch||!visible())throw e;
        await this.safeDisconnect();
        if(this.epoch!==epoch)throw Error(t('Подключение отменено'));
        if(!visible())throw Error(t('Приложение свёрнуто'));
        if(this.needsBond&&ble.isBonded&&ble.createBond&&!await ble.isBonded(this.id).catch(()=>true)){
          await ble.createBond(this.id,{timeout:30000});
          if(this.epoch!==epoch)throw Error(t('Подключение отменено'));
          if(!visible())throw Error(t('Приложение свёрнуто'));
        }
        if(cooldownMs>0){
          await sleep(cooldownMs);
          if(this.epoch!==epoch)throw Error(t('Подключение отменено'));
          if(!visible())throw Error(t('Приложение свёрнуто'));
        }
        retried=true;
        try{await ble.connect(this.id,onDisconnect,{timeout:15000});}
        catch(retryError){await this.safeDisconnect();throw retryError;}
      }
      if(this.epoch!==epoch)await this.cancel();
      let newlyBonded=false;
      if(this.needsBond&&ble.isBonded&&ble.createBond&&!await ble.isBonded(this.id)){
        try{await ble.createBond(this.id,{timeout:30000});newlyBonded=true;}
        catch(e){await this.safeDisconnect();throw e;}
        if(this.epoch!==epoch)await this.cancel();
      }
      if(settleMs>0){
        await sleep(settleMs);
        if(this.epoch!==epoch)await this.cancel();
      }
      if((newlyBonded||retried||this.needsCacheRefresh)&&typeof ble.discoverServices==='function'){
        try{await ble.discoverServices(this.id);this.needsCacheRefresh=false;}
        catch{
          if(this.epoch!==epoch)await this.cancel();
          if(!visible())throw Error(t('Приложение свёрнуто'));
        }
      }
      if(this.epoch!==epoch)await this.cancel();
      this.gatt.connected=true;return this.gatt;
    }
    disconnect(){
      const wasConnected=this.gatt.connected;this.gatt.connected=false;this.epoch++;this.connecting=null;
      this.closing=this.closing.catch(()=>{}).then(()=>this.safeDisconnect());
      // Preserve rejection for the next connect but avoid an unhandled rejection.
      this.closing.catch(()=>{});
      if(wasConnected)this.dispatchEvent(new Event('gattserverdisconnected'));
    }
  }
  const get=raw=>{let d=devices.get(raw.deviceId);if(!d){d=new Device(raw);devices.set(d.id,d);}else if(raw.name){d.name=raw.name;d.needsBond=!/ye630cr|yuwell/i.test(d.name);}return d;};
  return {
    async requestDevice(options){
      await initialize();if(!await ble.isEnabled())await ble.requestEnable();
      const services=[...new Set((options.filters||[]).flatMap(f=>f.services||[]))];
      let raw;
      try{raw=await selectDevice({services});}
      catch(e){if(/cancel|no device selected/i.test(e.message))throw new DOMException(t('Выбор отменён'),'NotFoundError');throw e;}
      storage?.setItem('x1-native-device-name',raw.name||'X1-G');
      return get(raw);
    },
    async getDevices(){
      const id=storage?.getItem('x1g-device-id');if(!id)return [];
      // Restore synchronously available identity even before Bluetooth permissions/radio are ready.
      // connect() initializes Bluetooth; failed connections then use the normal retry loop.
      return [get({deviceId:id,name:storage?.getItem('x1-native-device-name')||'X1-G'})];
    }
  };
}
