"use strict";
const form = document.getElementById("signin");
form.onsubmit = async event => {
  event.preventDefault();
  const button = form.querySelector("button");
  const message = document.getElementById("signin-message");
  button.disabled = true;
  message.textContent = "";
  try {
    const response = await fetch("/api/company-panel/login", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify(Object.fromEntries(new FormData(form))),
    });
    if (!response.ok) {
      const result = await response.json().catch(() => null);
      throw new Error(typeof result?.detail === "string" ? result.detail : "Не удалось войти.");
    }
    location.replace("/");
  } catch (error) {
    message.textContent = error.message;
  } finally {
    button.disabled = false;
  }
};
