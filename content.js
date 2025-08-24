// content.js
(() => {
  if (window.__IG_SCRAPER_INJECTED__) return;
  window.__IG_SCRAPER_INJECTED__ = true;

  const DEFAULTS = {
    username: "",
    email: "",
    followers: null,
    location: "",
    profileUrl: ""
  };

  let settings = { apiUrl: "", httpMethod: "POST", headersJson: "{}", autoSend: false };
  let lastData = { ...DEFAULTS };
  let panel, statusEl;

  chrome.storage.sync.get(
    { apiUrl: "", httpMethod: "POST", headersJson: "{}", autoSend: false },
    (res) => { settings = res; }
  );

  // Utilities
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function isProfilePage() {
    const parts = location.pathname.split("/").filter(Boolean);
    // profile page looks like: /username/
    return parts.length === 1 && !["explore", "p", "reels", "direct", "accounts"].includes(parts[0]);
  }

  function getMeta(property) {
    const el = document.querySelector(`meta[property="${property}"]`);
    return el?.content || "";
  }

  function parseCount(text) {
    if (!text) return null;
    text = String(text).trim();
    // Try to extract just the number part
    const numPartMatch = text.match(/([\d.,]+)\s*([KMB])?/i);
    if (!numPartMatch) return null;

    let numStr = numPartMatch[1].replace(/,/g, "");
    const suffix = (numPartMatch[2] || "").toUpperCase();

    let n = parseFloat(numStr);
    if (isNaN(n)) return null;

    if (suffix === "K") n *= 1e3;
    if (suffix === "M") n *= 1e6;
    if (suffix === "B") n *= 1e9;

    return Math.round(n);
  }

  function extractEmail(text) {
    if (!text) return "";
    // Check mailto links first
    const mailto = document.querySelector('a[href^="mailto:"]');
    if (mailto) {
      try {
        const u = new URL(mailto.href);
        return u.pathname || mailto.href.replace(/^mailto:/i, "");
      } catch {
        return mailto.href.replace(/^mailto:/i, "");
      }
    }
    const m = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    return m ? m[0] : "";
  }

  // -------- New helpers for robust location extraction --------
  function toTitleCase(str) {
    return (str || "")
      .split(/\s+/)
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : ""))
      .join(" ");
  }

  function shortenLocationCandidate(raw) {
    if (!raw) return "";
    // Keep the part before separators like "-", "–", "—", "|"
    const cut = raw.split(/[-–—|]/)[0];
    return (cut || raw).trim();
  }

  function normalizeLocationText(s) {
    if (!s) return "";
    let text = s.replace(/\s+/g, " ").trim();
    // Remove common marketing/noise phrases
    text = text.replace(/the\s+smart\s+city/ig, "");
    text = text.replace(/\bofficial\b/ig, "");
    text = text.replace(/[@#]\S+/g, ""); // remove handles or hashtags
    text = text.replace(/[|•]/g, " ");
    text = text.replace(/\s{2,}/g, " ").trim();
    // Trim punctuation and dashes
    text = text.replace(/^[,\-–—\s]+|[,\-–—\s]+$/g, "");
    // Title case
    text = toTitleCase(text);
    return text;
  }

  function locationWeightFor(el) {
    let weight = 1;
    try {
      const headerEl = document.querySelector("main header") || document.querySelector("header");
      if (headerEl && headerEl.contains(el)) weight += 10; // profile header gets heavy weight
      const rect = el.getBoundingClientRect?.();
      if (rect && rect.top >= 0 && rect.top < 800) weight += 2; // top of page gets bonus
    } catch {}
    return weight;
  }

  function extractLocationFromBio(text) {
    if (!text) return "";
    const patterns = [
      /📍\s*([^\n|•,]{2,60})/i,
      /based in\s*([^\n|•,]{2,60})/i,
      /from\s*([^\n|•,]{2,60})/i,
      /location\s*[:\-]?\s*([^\n|•,]{2,60})/i
    ];
    for (const re of patterns) {
      const m = text.match(re);
      if (m && m[1]) {
        const cand = shortenLocationCandidate(m[1]);
        const norm = normalizeLocationText(cand);
        if (norm) return norm;
      }
    }
    return "";
  }

  function extractLocationFromAnchors() {
    const anchors = Array.from(document.querySelectorAll('a[href^="/explore/locations/"]'));
    if (!anchors.length) return "";

    const counts = new Map(); // norm -> { score, shortestSample: string }
    for (const a of anchors) {
      let raw = (a.textContent || "").trim();
      if (!raw) continue;

      raw = shortenLocationCandidate(raw);
      if (!raw) continue;

      const norm = normalizeLocationText(raw);
      if (!norm || norm.length < 2) continue;

      const w = locationWeightFor(a);
      const entry = counts.get(norm) || { score: 0, shortestSample: norm };
      entry.score += w;
      if (!entry.shortestSample || raw.length < entry.shortestSample.length) {
        entry.shortestSample = normalizeLocationText(raw);
      }
      counts.set(norm, entry);
    }

    if (!counts.size) return "";

    // choose the one with highest score; tie-break by shortest sample
    let bestNorm = "";
    let best = null;
    for (const [norm, data] of counts.entries()) {
      if (
        !best ||
        data.score > best.score ||
        (data.score === best.score &&
          (data.shortestSample || norm).length < (best.shortestSample || bestNorm).length)
      ) {
        best = data;
        bestNorm = norm;
      }
    }
    return best?.shortestSample || bestNorm || "";
  }
  // ------------------------------------------------------------

  function scrapeNow() {
    const data = { ...DEFAULTS };

    // Profile URL + username
    const ogUrl = getMeta("og:url"); // e.g., https://www.instagram.com/USERNAME/
    if (ogUrl) {
      data.profileUrl = ogUrl;
      try {
        const u = new URL(ogUrl);
        const parts = u.pathname.split("/").filter(Boolean);
        if (parts.length >= 1) data.username = parts[0];
      } catch (_) {}
    }

    // Fallback username if not found
    if (!data.username) {
      const headerName = document.querySelector("header h2 span, header h1 span, header h2, header h1");
      if (headerName) data.username = headerName.textContent.trim();
    }

    // Followers: anchor to /followers/
    const followersLink = document.querySelector('a[href$="/followers/"]');
    if (followersLink) {
      const titleEl = followersLink.querySelector("span[title]");
      const raw = titleEl?.getAttribute("title") || followersLink.textContent || "";
      data.followers = parseCount(raw);
    }

    // Fallback followers from og:description
    if (!data.followers) {
      const ogDesc = getMeta("og:description"); // e.g. "872K Followers, 123 Following, 400 Posts - See ..."
      const m = ogDesc.match(/([\d.,]+)\s*([KMB])?\s*Followers/i);
      if (m) {
        data.followers = parseCount(m[0]);
      }
    }

    // Bio area text (header + immediate wrappers often contain the bio)
    const headerEl = document.querySelector("main header");
    let bioText = "";
    if (headerEl) {
      // header typically contains username, counts, and bio lines
      bioText = headerEl.innerText || "";
      // also check next siblings for any extra bio blocks
      let sib = headerEl.nextElementSibling;
      let hops = 0;
      while (sib && hops < 3) {
        bioText += "\n" + (sib.innerText || "");
        sib = sib.nextElementSibling;
        hops++;
      }
    } else {
      // fallback: use main region
      const main = document.querySelector("main");
      bioText = main ? main.innerText : document.body.innerText;
    }

    // Email
    data.email = extractEmail(bioText);

    // Location (new robust logic)
    let loc = extractLocationFromAnchors();
    if (!loc) {
      loc = extractLocationFromBio(bioText);
    }
    data.location = loc;

    // Normalize
    if (!data.profileUrl && data.username) {
      data.profileUrl = `https://www.instagram.com/${data.username}/`;
    }

    return data;
  }

  function createPanel() {
    if (document.getElementById("igsp-panel")) return;

    const handle = document.createElement("div");
    handle.id = "igsp-handle";
    handle.textContent = "IG Scraper";
    document.documentElement.appendChild(handle);

    const div = document.createElement("div");
    div.id = "igsp-panel";
    const dark =
      document.documentElement.matches(".dark, [data-theme='dark']") ||
      matchMedia("(prefers-color-scheme: dark)").matches;
    if (dark) div.classList.add("dark");

    div.innerHTML = `
      <div class="igsp-header">
        <div class="igsp-title">IG Profile Scraper</div>
        <div class="igsp-controls">
          <button class="secondary" id="igsp-refresh">Refresh</button>
          <button class="secondary" id="igsp-min">Min</button>
          <button class="secondary" id="igsp-close">Close</button>
        </div>
      </div>
      <div class="igsp-body">
        <div class="row">
          <label>Username</label>
          <input type="text" id="igsp-username" placeholder="username" />
        </div>
        <div class="row">
          <label>Profile URL</label>
          <input type="url" id="igsp-profileUrl" placeholder="https://www.instagram.com/..." />
        </div>
        <div class="row">
          <label>Email</label>
          <input type="text" id="igsp-email" placeholder="email@example.com" />
        </div>
        <div class="row">
          <label>Followers (number)</label>
          <input type="number" id="igsp-followers" placeholder="e.g., 872000" />
        </div>
        <div class="row">
          <label>Location (if any in bio)</label>
          <input type="text" id="igsp-location" placeholder="City, Country" />
        </div>

        <div class="igsp-actions">
          <button class="primary" id="igsp-send">Send to API</button>
          <button class="secondary" id="igsp-open-options">Options</button>
        </div>
        <div id="igsp-status"></div>
      </div>
    `;

    document.documentElement.appendChild(div);
    panel = div;
    statusEl = div.querySelector("#igsp-status");

    const minBtn = div.querySelector("#igsp-min");
    const closeBtn = div.querySelector("#igsp-close");
    const refreshBtn = div.querySelector("#igsp-refresh");
    const sendBtn = div.querySelector("#igsp-send");
    const openOptionsBtn = div.querySelector("#igsp-open-options");

    minBtn.addEventListener("click", () => {
      panel.style.display = "none";
      handle.style.display = "block";
    });
    handle.addEventListener("click", () => {
      panel.style.display = "block";
      handle.style.display = "none";
    });
    closeBtn.addEventListener("click", () => {
      panel.remove();
      handle.remove();
    });
    refreshBtn.addEventListener("click", () => {
      const d = scrapeNow();
      fillForm(d);
      logStatus("Refreshed.");
    });
    openOptionsBtn.addEventListener("click", () => {
      chrome.runtime.openOptionsPage();
    });
    sendBtn.addEventListener("click", async () => {
      const payload = readForm();
      await sendToApi(payload);
    });
  }

  function fillForm(data) {
    lastData = data;
    panel.querySelector("#igsp-username").value = data.username || "";
    panel.querySelector("#igsp-profileUrl").value = data.profileUrl || "";
    panel.querySelector("#igsp-email").value = data.email || "";
    panel.querySelector("#igsp-followers").value = data.followers != null ? String(data.followers) : "";
    panel.querySelector("#igsp-location").value = data.location || "";
  }

  function readForm() {
    return {
      username: panel.querySelector("#igsp-username").value.trim(),
      profileUrl: panel.querySelector("#igsp-profileUrl").value.trim(),
      email: panel.querySelector("#igsp-email").value.trim(),
      followers: Number(panel.querySelector("#igsp-followers").value) || null,
      location: panel.querySelector("#igsp-location").value.trim()
    };
  }

  function logStatus(msg) {
    if (statusEl) {
      const ts = new Date().toLocaleTimeString();
      statusEl.textContent = `[${ts}] ${msg}`;
    }
  }

  async function sendToApi(payload) {
    if (!payload.username || !payload.profileUrl) {
      logStatus("Missing username/profileUrl.");
      return;
    }
    if (!settings.apiUrl) {
      logStatus("API URL not set. Open Options to set.");
      return;
    }
    logStatus("Sending...");
    const response = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: "SEND_TO_API", payload }, resolve);
    });
    if (response?.ok) {
      logStatus(`Sent! Status ${response.status}`);
    } else {
      logStatus(`Error: ${response?.error || response?.status || "Unknown error"}`);
    }
  }

  // Observe dynamic changes (Instagram is SPA)
  function startObserver() {
    const observer = new MutationObserver(() => {
      if (!isProfilePage()) return;
      // If followers link or location anchors appear, refresh values
      const f = document.querySelector('a[href$="/followers/"]');
      const locA = document.querySelector('a[href^="/explore/locations/"]');
      if (f || locA) {
        const d = scrapeNow();
        // Only update if something changed
        if (JSON.stringify(d) !== JSON.stringify(lastData)) {
          fillForm(d);
          if (settings.autoSend) {
            sendToApi(d);
          }
        }
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  async function init() {
    if (!isProfilePage()) return;
    // Delay to allow initial content mount
    await sleep(800);
    createPanel();
    const data = scrapeNow();
    fillForm(data);
    if (settings.autoSend) {
      await sendToApi(data);
    }
    startObserver();
  }

  init();
})();




// // content.js
// (() => {
//     if (window.__IG_SCRAPER_INJECTED__) return;
//     window.__IG_SCRAPER_INJECTED__ = true;
  
//     const DEFAULTS = {
//       username: "",
//       email: "",
//       followers: null,
//       location: "",
//       profileUrl: ""
//     };
  
//     let settings = { apiUrl: "", httpMethod: "POST", headersJson: "{}", autoSend: false };
//     let lastData = { ...DEFAULTS };
//     let panel, statusEl;
  
//     chrome.storage.sync.get(
//       { apiUrl: "", httpMethod: "POST", headersJson: "{}", autoSend: false },
//       (res) => { settings = res; }
//     );
  
//     // Utilities
//     const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  
//     function isProfilePage() {
//       const parts = location.pathname.split("/").filter(Boolean);
//       // profile page looks like: /username/
//       return parts.length === 1 && !["explore", "p", "reels", "direct", "accounts"].includes(parts[0]);
//     }
  
//     function getMeta(property) {
//       const el = document.querySelector(`meta[property="${property}"]`);
//       return el?.content || "";
//     }
  
//     function parseCount(text) {
//       if (!text) return null;
//       text = String(text).trim();
  
//       // Try to extract just the number part
//       const numPartMatch = text.match(/([\d.,]+)\s*([KMB])?/i);
//       if (!numPartMatch) return null;
  
//       let numStr = numPartMatch[1].replace(/,/g, "");
//       const suffix = (numPartMatch[2] || "").toUpperCase();
  
//       let n = parseFloat(numStr);
//       if (isNaN(n)) return null;
  
//       if (suffix === "K") n *= 1e3;
//       if (suffix === "M") n *= 1e6;
//       if (suffix === "B") n *= 1e9;
  
//       return Math.round(n);
//     }
  
//     function extractEmail(text) {
//       if (!text) return "";
//       // Check mailto links first
//       const mailto = document.querySelector('a[href^="mailto:"]');
//       if (mailto) {
//         const u = new URL(mailto.href);
//         return u.pathname || mailto.href.replace(/^mailto:/i, "");
//       }
//       const m = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
//       return m ? m[0] : "";
//     }
  
//     function extractLocation(text) {
//       if (!text) return "";
//       const patterns = [
//         /📍\s*([^\n|•,]{2,60})/i,
//         /based in\s*([^\n|•,]{2,60})/i,
//         /from\s*([^\n|•,]{2,60})/i,
//         /location\s*[:\-]?\s*([^\n|•,]{2,60})/i
//       ];
//       for (const re of patterns) {
//         const m = text.match(re);
//         if (m && m[1]) return m[1].trim();
//       }
//       return "";
//     }
  
//     function scrapeNow() {
//       const data = { ...DEFAULTS };
  
//       // Profile URL + username
//       const ogUrl = getMeta("og:url"); // e.g., https://www.instagram.com/USERNAME/
//       if (ogUrl) {
//         data.profileUrl = ogUrl;
//         try {
//           const u = new URL(ogUrl);
//           const parts = u.pathname.split("/").filter(Boolean);
//           if (parts.length >= 1) data.username = parts[0];
//         } catch (_) {}
//       }
  
//       // Fallback username if not found
//       if (!data.username) {
//         const headerName = document.querySelector("header h2 span, header h1 span, header h2, header h1");
//         if (headerName) data.username = headerName.textContent.trim();
//       }
  
//       // Followers: anchor to /followers/
//       const followersLink = document.querySelector('a[href$="/followers/"]');
//       if (followersLink) {
//         const titleEl = followersLink.querySelector("span[title]");
//         const raw = titleEl?.getAttribute("title") || followersLink.textContent || "";
//         data.followers = parseCount(raw);
//       }
  
//       // Fallback followers from og:description
//       if (!data.followers) {
//         const ogDesc = getMeta("og:description"); // e.g. "872K Followers, 123 Following, 400 Posts - See ..."
//         const m = ogDesc.match(/([\d.,]+)\s*([KMB])?\s*Followers/i);
//         if (m) {
//           data.followers = parseCount(m[0]);
//         }
//       }
  
//       // Bio area text (header + immediate wrappers often contain the bio)
//       const headerEl = document.querySelector("main header");
//       let bioText = "";
//       if (headerEl) {
//         // header typically contains username, counts, and bio lines
//         bioText = headerEl.innerText || "";
//         // also check next siblings for any extra bio blocks
//         let sib = headerEl.nextElementSibling;
//         let hops = 0;
//         while (sib && hops < 3) {
//           bioText += "\n" + (sib.innerText || "");
//           sib = sib.nextElementSibling;
//           hops++;
//         }
//       } else {
//         // fallback: use main region
//         const main = document.querySelector("main");
//         bioText = main ? main.innerText : document.body.innerText;
//       }
  
//       // Email
//       data.email = extractEmail(bioText);
  
//       // Location
//       data.location = extractLocation(bioText);
  
//       // Normalize
//       if (!data.profileUrl && data.username) {
//         data.profileUrl = `https://www.instagram.com/${data.username}/`;
//       }
  
//       return data;
//     }
  
//     function createPanel() {
//       if (document.getElementById("igsp-panel")) return;
  
//       const handle = document.createElement("div");
//       handle.id = "igsp-handle";
//       handle.textContent = "IG Scraper";
//       document.documentElement.appendChild(handle);
  
//       const div = document.createElement("div");
//       div.id = "igsp-panel";
//       const dark = document.documentElement.matches(".dark, [data-theme='dark']") ||
//                    matchMedia("(prefers-color-scheme: dark)").matches;
//       if (dark) div.classList.add("dark");
  
//       div.innerHTML = `
//         <div class="igsp-header">
//           <div class="igsp-title">IG Profile Scraper</div>
//           <div class="igsp-controls">
//             <button class="secondary" id="igsp-refresh">Refresh</button>
//             <button class="secondary" id="igsp-min">Min</button>
//             <button class="secondary" id="igsp-close">Close</button>
//           </div>
//         </div>
//         <div class="igsp-body">
//           <div class="row">
//             <label>Username</label>
//             <input type="text" id="igsp-username" placeholder="username" />
//           </div>
//           <div class="row">
//             <label>Profile URL</label>
//             <input type="url" id="igsp-profileUrl" placeholder="https://www.instagram.com/..." />
//           </div>
//           <div class="row">
//             <label>Email</label>
//             <input type="text" id="igsp-email" placeholder="email@example.com" />
//           </div>
//           <div class="row">
//             <label>Followers (number)</label>
//             <input type="number" id="igsp-followers" placeholder="e.g., 872000" />
//           </div>
//           <div class="row">
//             <label>Location (if any in bio)</label>
//             <input type="text" id="igsp-location" placeholder="City, Country" />
//           </div>
  
//           <div class="igsp-actions">
//             <button class="primary" id="igsp-send">Send to API</button>
//             <button class="secondary" id="igsp-open-options">Options</button>
//           </div>
//           <div id="igsp-status"></div>
//         </div>
//       `;
  
//       document.documentElement.appendChild(div);
//       panel = div;
//       statusEl = div.querySelector("#igsp-status");
  
//       const minBtn = div.querySelector("#igsp-min");
//       const closeBtn = div.querySelector("#igsp-close");
//       const refreshBtn = div.querySelector("#igsp-refresh");
//       const sendBtn = div.querySelector("#igsp-send");
//       const openOptionsBtn = div.querySelector("#igsp-open-options");
  
//       minBtn.addEventListener("click", () => {
//         panel.style.display = "none";
//         handle.style.display = "block";
//       });
//       handle.addEventListener("click", () => {
//         panel.style.display = "block";
//         handle.style.display = "none";
//       });
//       closeBtn.addEventListener("click", () => {
//         panel.remove();
//         handle.remove();
//       });
//       refreshBtn.addEventListener("click", () => {
//         const d = scrapeNow();
//         fillForm(d);
//         logStatus("Refreshed.");
//       });
//       openOptionsBtn.addEventListener("click", () => {
//         chrome.runtime.openOptionsPage();
//       });
//       sendBtn.addEventListener("click", async () => {
//         const payload = readForm();
//         await sendToApi(payload);
//       });
//     }
  
//     function fillForm(data) {
//       lastData = data;
//       panel.querySelector("#igsp-username").value = data.username || "";
//       panel.querySelector("#igsp-profileUrl").value = data.profileUrl || "";
//       panel.querySelector("#igsp-email").value = data.email || "";
//       panel.querySelector("#igsp-followers").value = data.followers != null ? String(data.followers) : "";
//       panel.querySelector("#igsp-location").value = data.location || "";
//     }
  
//     function readForm() {
//       return {
//         username: panel.querySelector("#igsp-username").value.trim(),
//         profileUrl: panel.querySelector("#igsp-profileUrl").value.trim(),
//         email: panel.querySelector("#igsp-email").value.trim(),
//         followers: Number(panel.querySelector("#igsp-followers").value) || null,
//         location: panel.querySelector("#igsp-location").value.trim()
//       };
//     }
  
//     function logStatus(msg) {
//       if (statusEl) {
//         const ts = new Date().toLocaleTimeString();
//         statusEl.textContent = `[${ts}] ${msg}`;
//       }
//     }
  
//     async function sendToApi(payload) {
//       if (!payload.username || !payload.profileUrl) {
//         logStatus("Missing username/profileUrl.");
//         return;
//       }
//       if (!settings.apiUrl) {
//         logStatus("API URL not set. Open Options to set.");
//         return;
//       }
//       logStatus("Sending...");
//       const response = await new Promise((resolve) => {
//         chrome.runtime.sendMessage({ type: "SEND_TO_API", payload }, resolve);
//       });
//       if (response?.ok) {
//         logStatus(`Sent! Status ${response.status}`);
//       } else {
//         logStatus(`Error: ${response?.error || response?.status || "Unknown error"}`);
//       }
//     }
  
//     // Observe dynamic changes (Instagram is SPA)
//     function startObserver() {
//       const observer = new MutationObserver(() => {
//         if (!isProfilePage()) return;
//         // If followers link appears, we can refresh values
//         const f = document.querySelector('a[href$="/followers/"]');
//         if (f) {
//           const d = scrapeNow();
//           // Only update if something changed
//           if (JSON.stringify(d) !== JSON.stringify(lastData)) {
//             fillForm(d);
//             if (settings.autoSend) {
//               sendToApi(d);
//             }
//           }
//         }
//       });
//       observer.observe(document.documentElement, { childList: true, subtree: true });
//     }
  
//     async function init() {
//       if (!isProfilePage()) return;
//       // Delay to allow initial content mount
//       await sleep(800);
//       createPanel();
//       const data = scrapeNow();
//       fillForm(data);
//       if (settings.autoSend) {
//         await sendToApi(data);
//       }
//       startObserver();
//     }
  
//     init();
//   })();