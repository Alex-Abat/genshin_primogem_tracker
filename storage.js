(function () {
  "strict";

  // Ключи, входящие в сохраняемое состояние приложения.
  const KEYS = ["userSettings", "balance", "transactions", "wishes", "weeklyPlan", "metadata"];
  const SCHEMA_VERSION = 2;

  // Журнал используется Telegram-хранилищем для восстановления записи при сбое.
  const JOURNAL_KEY = "__teyvat_atomic_journal__";

  // Адаптер Telegram DeviceStorage: преобразует callback API Telegram в Promise.
  class TelegramStorage {
    constructor(deviceStorage) {
      this.deviceStorage = deviceStorage;
      this.name = "telegram";
    }

    isSupported() {
      return Boolean(this.deviceStorage && ["setItem", "getItem", "removeItem"].every((name) => typeof this.deviceStorage[name] === "function"));
    }

    async probe() {
      if (!this.isSupported()) throw new Error("UNSUPPORTED");
      const key = "__teyvat_storage_probe__";
      await this.setItem(key, "1");
      const value = await this.getItem(key);
      await this.removeItem(key);
      if (value !== "1") throw new Error("UNSUPPORTED");
    }

    setItem(key, value) {
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error, stored) => {
          if (settled) return;
          settled = true;
          if (error) {
            reject(new Error(String(error)));
            return;
          }
          if (stored !== true) {
            reject(new Error("DeviceStorage did not confirm the write"));
            return;
          }
          resolve();
        };
        try {
          this.deviceStorage.setItem(key, value, finish);
        } catch (error) {
          finish(error, false);
        }
      });
    }

    getItem(key) {
      return new Promise((resolve, reject) => {
        let settled = false;
        try {
          this.deviceStorage.getItem(key, (...args) => {
            if (settled) return;
            settled = true;
            const error = args[0];
            if (error) {
              reject(new Error(String(error)));
              return;
            }
            resolve(args[1] ?? null);
          });
        } catch (error) {
          reject(error);
        }
      });
    }

    removeItem(key) {
      return new Promise((resolve, reject) => {
        try {
          this.deviceStorage.removeItem(key, (error, removed) => {
            if (error) {
              reject(new Error(String(error)));
              return;
            }
            if (removed !== true) {
              reject(new Error("DeviceStorage did not confirm removal"));
              return;
            }
            resolve();
          });
        } catch (error) {
          reject(error);
        }
      });
    }

    clear() {
      return Promise.all(KEYS.map((key) => this.removeItemSafe(key).catch(() => undefined)))
        .then(() => this.removeItemSafe(JOURNAL_KEY))
        .then(() => undefined);
    }

    async removeItemSafe(key) {
      try {
        await this.removeItem(key);
      } catch (error) {
        if (/not confirm removal/i.test(error.message)) return;
        throw error;
      }
    }

    async recoverJournal() {
      let raw;
      try {
        raw = await this.getItem(JOURNAL_KEY);
      } catch (_) {
        return;
      }
      if (raw == null) return;
      let journal;
      try {
        journal = JSON.parse(raw);
      } catch (_) {
        return;
      }
      if (journal && journal.pending && typeof journal.pending === "object") {
        try {
          for (const [key, value] of Object.entries(journal.pending)) {
            if (KEYS.includes(key)) await this.setItem(key, value);
          }
          await this.removeItemSafe(JOURNAL_KEY);
        } catch (_) {}
        return;
      }
      if (journal && journal.previous && typeof journal.previous === "object") {
        try {
          for (const [key, value] of Object.entries(journal.previous)) {
            if (!KEYS.includes(key)) continue;
            if (value === null) await this.removeItemSafe(key);
            else await this.setItem(key, value);
          }
          await this.removeItemSafe(JOURNAL_KEY);
        } catch (_) {}
      }
    }

    async getMany(keys) {
      const result = {};
      for (const key of keys) result[key] = await this.getItem(key);
      return result;
    }

    async setMany(values) {
      const entries = Object.entries(values);
      const previous = await this.getMany(entries.map(([key]) => key));
      await this.setItem(JOURNAL_KEY, JSON.stringify({ previous, pending: values }));
      try {
        for (const [key, value] of entries) await this.setItem(key, value);
        await this.removeItem(JOURNAL_KEY);
      } catch (error) {
        for (const [key, value] of Object.entries(previous)) {
          try {
            if (value === null) await this.removeItemSafe(key);
            else await this.setItem(key, value);
          } catch (_) {}
        }
        try { await this.removeItemSafe(JOURNAL_KEY); } catch (_) {}
        throw error;
      }
    }
  }

  // Адаптер обычного браузера: состояние хранится в IndexedDB.
  class BrowserStorage {
    constructor() {
      this.name = "indexeddb";
      this.dbName = "teyvat-monitor";
      this.storeName = "kv";
    }

    open() {
      if (!globalThis.indexedDB) return Promise.reject(new Error("UNSUPPORTED"));
      if (this.dbPromise) return this.dbPromise;
      this.dbPromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(this.dbName, 1);
        request.onupgradeneeded = () => {
          if (!request.result.objectStoreNames.contains(this.storeName)) request.result.createObjectStore(this.storeName);
        };
        request.onerror = () => reject(request.error || new Error("IndexedDB error"));
        request.onsuccess = () => resolve(request.result);
      });
      return this.dbPromise;
    }

    async getMany(keys) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const transaction = db.transaction(this.storeName, "readonly");
        const store = transaction.objectStore(this.storeName);
        const result = {};
        let pending = keys.length;
        if (!pending) return resolve(result);
        keys.forEach((key) => {
          const request = store.get(key);
          request.onsuccess = () => { result[key] = request.result ?? null; if (!--pending) resolve(result); };
          request.onerror = () => reject(request.error);
        });
      });
    }

    async setMany(values) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const transaction = db.transaction(this.storeName, "readwrite");
        const store = transaction.objectStore(this.storeName);
        Object.entries(values).forEach(([key, value]) => store.put(value, key));
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error || new Error("IndexedDB save error"));
        transaction.onabort = () => reject(transaction.error || new Error("IndexedDB save aborted"));
      });
    }

    async removeItem(key) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const transaction = db.transaction(this.storeName, "readwrite");
        transaction.objectStore(this.storeName).delete(key);
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
      });
    }

    async clear() {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const transaction = db.transaction(this.storeName, "readwrite");
        transaction.objectStore(this.storeName).clear();
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
      });
    }
  }

  class StorageManager {
    constructor(tg) {
      this.tg = tg;
      this.adapter = null;
    }

    async initialize() {
      const device = this.tg?.DeviceStorage;
      if (device) {
        const telegram = new TelegramStorage(device);
        if (telegram.isSupported()) {
          try {
            await telegram.probe();
            await telegram.recoverJournal();
            this.adapter = telegram;
            return this.adapter.name;
          } catch (_) {}
        }
      }
      const browser = new BrowserStorage();
      await browser.open();
      this.adapter = browser;
      return this.adapter.name;
    }

    serialize(value) { return JSON.stringify(value); }

    async load() {
      // Получает все ключи, разбирает JSON и применяет миграцию формата.
      if (!this.adapter) await this.initialize();
      const raw = await this.adapter.getMany(KEYS);
      const parsed = {};
      for (const key of KEYS) {
        try { parsed[key] = raw[key] == null ? null : JSON.parse(raw[key]); }
        catch (_) { parsed[key] = null; }
      }
      return migrate(parsed);
    }

    async save(values) {
      // Сериализует значения ключей перед записью в выбранный адаптер.
      if (!this.adapter) await this.initialize();
      const serialized = {};
      for (const [key, value] of Object.entries(values)) serialized[key] = this.serialize(value);
      await this.adapter.setMany(serialized);
    }

    async clear() {
      if (!this.adapter) await this.initialize();
      await this.adapter.clear();
    }
  }

  function migrate(raw) {
    // Приводит старые версии сохраненного состояния к актуальной схеме.
    const settings = raw.userSettings && typeof raw.userSettings === "object" ? raw.userSettings : {};
    const transactions = (Array.isArray(raw.transactions) ? raw.transactions : []).map((item, index) => ({
      id: item.id || `migrated-${index}`,
      time: typeof item.time === "string" ? item.time : (item.date || new Date().toISOString()),
      delta: Number(item.delta ?? item.amount ?? 0),
      note: String(item.note ?? item.description ?? "")
    })).filter((item) => Number.isFinite(item.delta));
    const wishes = Array.isArray(raw.wishes) ? raw.wishes : [];
    let balance = Number(raw.balance);
    if (!Number.isFinite(balance)) balance = transactions.reduce((sum, item) => sum + (Number(item.delta) || 0), 0);
    let weeklyPlan = raw.weeklyPlan && typeof raw.weeklyPlan === "object" ? raw.weeklyPlan : null;
    if (weeklyPlan && typeof weeklyPlan.week === "string") {
      const targets = weeklyPlan.targets && typeof weeklyPlan.targets === "object" ? weeklyPlan.targets : {};
      const targetEntries = weeklyPlan.target && typeof weeklyPlan.target === "object" ? weeklyPlan.target : {};
      weeklyPlan = {
        ...weeklyPlan,
        days: Number(weeklyPlan.days || 7),
        pulls: Number(weeklyPlan.pulls || 0),
        mode: weeklyPlan.mode || "random",
        carry: Boolean(weeklyPlan.carry),
        targets: { ...targetEntries, ...targets }
      };
    }
    const metadata = raw.metadata && typeof raw.metadata === "object" ? raw.metadata : {};
    return {
      userSettings: settings,
      balance,
      transactions,
      wishes,
      weeklyPlan,
      metadata: { ...metadata, schemaVersion: SCHEMA_VERSION }
    };
  }

  window.TeyvatStorage = { StorageManager, KEYS, SCHEMA_VERSION, migrate };
})();
