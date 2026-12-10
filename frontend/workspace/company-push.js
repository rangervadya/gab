"use strict";

const companyPush = (() => {
  let api;
  let ready;
  let device = null;
  let configured = false;
  const toggle = document.getElementById("push-toggle");
  const test = document.getElementById("push-test");
  const message = document.getElementById("push-message");

  function update() {
    toggle.textContent = configured ? "Выключить уведомления на этом устройстве" : "Включить уведомления на этом устройстве";
    test.hidden = !configured;
  }

  function post(path, body, method = "POST") {
    return api("/push/" + path, {method, headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
  }

  function keyBytes(value) {
    const encoded = (value + "=".repeat((4 - value.length % 4) % 4)).replace(/-/g, "+").replace(/_/g, "/");
    return Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
  }

  async function connect() {
    if (Notification.permission !== "granted" && await Notification.requestPermission() !== "granted") {
      throw new Error("Разрешите уведомления в настройках браузера.");
    }
    const registration = await ready;
    device = await registration.pushManager.getSubscription();
    if (!device) {
      const result = await api("/push/key");
      device = await registration.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: keyBytes(result.key)});
    }
    await post("subscription", device.toJSON());
    configured = true;
    message.textContent = "Уведомления включены.";
  }

  async function disconnect() {
    if (device) {
      await post("subscription", {endpoint: device.endpoint}, "DELETE");
      await device.unsubscribe();
    }
    device = null;
    configured = false;
    message.textContent = "Уведомления выключены.";
  }

  function init(request) {
    api = request;
    if (!window.isSecureContext || !("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
      message.textContent = "На iPhone добавьте сайт на экран «Домой» и откройте с иконки. Доступность зависит от браузера.";
      return;
    }
    ready = navigator.serviceWorker.register("/workspace-assets/company-worker.js", {scope: "/"})
      .then(() => navigator.serviceWorker.ready);
    ready.then(async registration => {
      device = await registration.pushManager.getSubscription();
      if (device && Notification.permission === "granted") {
        await post("subscription", device.toJSON());
        configured = true;
      }
    }).catch(error => { message.textContent = error.message; }).finally(() => {
      toggle.disabled = false;
      update();
    });
    toggle.onclick = async () => {
      toggle.disabled = true;
      try {
        if (configured) await disconnect();
        else await connect();
      } catch (error) {
        message.textContent = error.message;
      } finally {
        toggle.disabled = false;
        update();
      }
    };
    test.onclick = async () => {
      test.disabled = true;
      try {
        await post("test", {endpoint: device.endpoint});
        message.textContent = "Тест поставлен в очередь.";
      } catch (error) {
        message.textContent = error.message;
      } finally {
        test.disabled = false;
      }
    };
  }

  async function signout() {
    try {
      if (device) await device.unsubscribe();
    } catch {
      // The server removed the device with its session.
    }
  }

  return {init, signout};
})();
