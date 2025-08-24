// options.js
function $(id) { return document.getElementById(id); }

function show(msg) {
  $("status").textContent = msg;
}

async function save() {
  const apiUrl = $("apiUrl").value.trim();
  const httpMethod = $("httpMethod").value;
  const headersJson = $("headersJson").value.trim() || "{}";
  const autoSend = $("autoSend").checked;

  try {
    if (headersJson) JSON.parse(headersJson);
  } catch (e) {
    show("Invalid headers JSON: " + e.message);
    return;
  }

  chrome.storage.sync.set({ apiUrl, httpMethod, headersJson, autoSend }, () => {
    show("Saved.");
  });
}

function originPattern(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}/*`;
  } catch (_) {
    return null;
  }
}

function requestHostPermission() {
  const apiUrl = $("apiUrl").value.trim();
  if (!apiUrl) {
    show("Enter API URL first.");
    return;
  }
  const origin = originPattern(apiUrl);
  if (!origin) {
    show("Invalid API URL.");
    return;
  }
  chrome.permissions.request({ origins: [origin] }, (granted) => {
    show(granted ? "Host permission granted." : "Host permission denied.");
  });
}

function load() {
  chrome.storage.sync.get(
    { apiUrl: "", httpMethod: "POST", headersJson: "{}", autoSend: false },
    (res) => {
      $("apiUrl").value = res.apiUrl || "";
      $("httpMethod").value = res.httpMethod || "POST";
      $("headersJson").value = res.headersJson || "{}";
      $("autoSend").checked = !!res.autoSend;
    }
  );
}

document.addEventListener("DOMContentLoaded", () => {
  load();
  $("save").addEventListener("click", save);
  $("testPerms").addEventListener("click", requestHostPermission);
});