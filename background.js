// background.js

async function getSettings() {
    return new Promise((resolve) => {
      chrome.storage.sync.get(
        {
          apiUrl: "",
          httpMethod: "POST",
          headersJson: "{}", // JSON string
          autoSend: false
        },
        resolve
      );
    });
  }
  
  function originPattern(url) {
    try {
      const u = new URL(url);
      return `${u.protocol}//${u.host}/*`;
    } catch {
      return null;
    }
  }
  
  async function ensureHostPermissionFor(url) {
    const origin = originPattern(url);
    if (!origin) return false;
  
    const has = await chrome.permissions.contains({ origins: [origin] });
    if (has) return true;
  
    return new Promise((resolve) => {
      chrome.permissions.request({ origins: [origin] }, (granted) => resolve(granted));
    });
  }
  
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === "SEND_TO_API") {
      (async () => {
        const { apiUrl, httpMethod, headersJson } = await getSettings();
  
        if (!apiUrl) {
          sendResponse({ ok: false, error: "API URL not set. Open extension options and set it." });
          return;
        }
  
        const granted = await ensureHostPermissionFor(apiUrl);
        if (!granted) {
          sendResponse({ ok: false, error: "Host permission not granted for API URL." });
          return;
        }
  
        let headers = { "Content-Type": "application/json" };
        try {
          const custom = JSON.parse(headersJson || "{}");
          headers = { ...headers, ...custom };
        } catch (_) {
          // ignore invalid custom headers
        }
  
        try {
          const res = await fetch(apiUrl, {
            method: httpMethod || "POST",
            headers,
            body: JSON.stringify(message.payload)
          });
          const text = await res.text();
          sendResponse({ ok: res.ok, status: res.status, body: text });
        } catch (err) {
          sendResponse({ ok: false, error: String(err) });
        }
      })();
  
      return true; // keep message channel open
    }
  });