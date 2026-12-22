const statusEl = document.querySelector("#status");
const transcriptEl = document.querySelector("#transcript");
const languageEl = document.querySelector("#language");
const toggleEl = document.querySelector("#toggle");
const muteEl = document.querySelector("#mute");
const autoResumeEl = document.querySelector("#auto-resume");
const resetEl = document.querySelector("#reset");
const courseRow = document.querySelector("#course-row");
const videoRow = document.querySelector("#video-row");
const courseEl = document.querySelector("#course");
const videoEl = document.querySelector("#video");
let emptyEl = transcriptEl.querySelector(".empty");

const LANGUAGES = { en: "English", hi: "Hindi" };
const LANGUAGE_KEY = "language";
const AUTO_RESUME_KEY = "autoResume";
let recording = false;
let playbackMuted = false;
let autoResumeOn = true;
let panelTabId = null;
let panelWindowId = null;
let capturePending = false;
let sessionLanguage = "";
let sessionModel = "";
let sessionDevice = "";
let sessionCompute = "";
let sessionClock = "";

void initPanel();

async function initPanel() {
    await Promise.all([restoreLanguage(), restoreAutoResume()]);
    try {
        const tab = await currentWindowTab();
        if (tab && panelTabId == null) {
            panelTabId = tab.id;
            panelWindowId = tab.windowId;
        }
    } catch (error) {
        console.error(`tabs.query: ${error.message || error}`);
    }
    await syncState();
}

async function currentWindowTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab || null;
}

// The panel outlives capture, so ask the worker instead of trusting the last message.
async function syncState() {
    try {
        const tabId = panelTabId;
        if (tabId == null || capturePending) return;
        const reply = await chrome.runtime.sendMessage({
            target: "background",
            type: "STATE",
            tabId
        });
        if (panelTabId !== tabId || capturePending) return;
        setRecording(Boolean(reply?.capturing));
        if (reply?.capturing) {
            // A reopened panel gets no STATUS replay, so ask the capture for the names.
            const info = await chrome.runtime.sendMessage({
                target: "offscreen",
                type: "INFO",
                tabId
            });
            if (info && panelTabId === tabId) {
                showMeta(info);
                setPlaybackMuted(Boolean(info.muted));
            }
        } else {
            clearMeta();
            setPlaybackMuted(false);
        }
    } catch {
        // worker asleep: leave the button on Start
    }
}

function showMeta({ title = "", course = "" } = {}) {
    if (title) {
        videoEl.textContent = title;
        videoRow.hidden = false;
    }

    // A course equal to the video name would only repeat the line above.
    const distinct = Boolean(course) && course.toLowerCase() !== title.toLowerCase();
    courseEl.textContent = distinct ? course : "";
    courseRow.hidden = !distinct;
}

function clearMeta() {
    videoEl.textContent = "";
    courseEl.textContent = "";
    videoRow.hidden = true;
    courseRow.hidden = true;
}

function setRecording(on) {
    recording = on;
    if (!toggleEl) return;
    toggleEl.textContent = on ? "Stop" : "Start";
    if (muteEl) muteEl.disabled = !on;
    if (!on) setPlaybackMuted(false);
}

function setPlaybackMuted(muted) {
    playbackMuted = Boolean(muted);
    if (!muteEl) return;
    muteEl.textContent = playbackMuted ? "Unmute" : "Mute";
}

function resetTranscript() {
    transcriptEl.replaceChildren();
    emptyEl = document.createElement("p");
    emptyEl.className = "empty";
    emptyEl.textContent = "Play a lecture in this tab, then press Start.";
    transcriptEl.append(emptyEl);
}

function resetView() {
    resetTranscript();
    clearMeta();
    setRecording(false);
    setReset(false);
    sessionLanguage = "";
    sessionModel = "";
    sessionDevice = "";
    sessionCompute = "";
    sessionClock = "";
    statusEl.textContent = "Idle";
}

muteEl?.addEventListener("click", () => {
    void togglePlaybackMute();
});

async function togglePlaybackMute() {
    const next = !playbackMuted;
    setPlaybackMuted(next);
    try {
        const tabId = panelTabId ?? (await currentWindowTab())?.id;
        if (tabId == null) throw new Error("No active tab");
        const reply = await chrome.runtime.sendMessage({
            target: "offscreen",
            type: "MUTE",
            tabId,
            muted: next
        });
        if (reply?.muted != null) setPlaybackMuted(reply.muted);
    } catch (error) {
        setPlaybackMuted(!next);
        console.error(`sendMessage: ${error.message || error}`);
    }
}

function setAutoResume(enabled) {
    autoResumeOn = Boolean(enabled);
    if (!autoResumeEl) return;
    autoResumeEl.textContent = autoResumeOn ? "Auto-resume: On" : "Auto-resume: Off";
}

autoResumeEl?.addEventListener("click", () => {
    void toggleAutoResume();
});

async function restoreAutoResume() {
    try {
        const { autoResume } = await chrome.storage.session.get(AUTO_RESUME_KEY);
        if (typeof autoResume === "boolean") setAutoResume(autoResume);
    } catch (error) {
        console.error(`storage.session.get: ${error.message || error}`);
    }
}

async function toggleAutoResume() {
    const next = !autoResumeOn;
    if (recording) {
        try {
            const tabId = panelTabId ?? (await currentWindowTab())?.id;
            if (tabId == null) throw new Error("No active tab");
            const reply = await chrome.tabs.sendMessage(tabId, {
                target: "clock",
                type: "AUTO_RESUME",
                enabled: next
            });
            if (reply?.autoResume != null) setAutoResume(reply.autoResume);
            else setAutoResume(next);
        } catch (error) {
            console.error(`tabs.sendMessage: ${error.message || error}`);
            statusEl.textContent = "Auto-resume toggle failed";
            return;
        }
    } else {
        setAutoResume(next);
    }

    try {
        await chrome.storage.session.set({ [AUTO_RESUME_KEY]: autoResumeOn });
    } catch (error) {
        console.error(`storage.session.set: ${error.message || error}`);
    }
}

// Reset is only useful once a session has ended; it clears the panel, never the file.
function setReset(available) {
    if (resetEl) resetEl.disabled = !available;
}

resetEl?.addEventListener("click", () => {
    resetTranscript();
    setReset(false);
});

toggleEl?.addEventListener("click", () => {
    void toggleCapture();
});

async function toggleCapture() {
    toggleEl.disabled = true;
    try {
        if (recording) {
            const tabId = panelTabId ?? (await currentWindowTab())?.id;
            if (tabId == null) throw new Error("No active tab");
            // The panel is the only place that stops now; flip the label first
            // so a closed offscreen document cannot leave a dead Stop button.
            setRecording(false);
            setReset(true);
            await chrome.runtime.sendMessage({ target: "offscreen", type: "STOP", tabId });
            return;
        }

        const tab = await currentWindowTab();
        if (!tab?.id) throw new Error("No active tab");
        if (panelTabId !== tab.id) {
            panelTabId = tab.id;
            panelWindowId = tab.windowId;
            resetView();
        }
        capturePending = true;
        const reply = await chrome.runtime.sendMessage({
            target: "background",
            type: "START",
            tabId: tab.id,
            language: languageEl?.value || "en",
            autoResume: autoResumeOn
        });

        if (!reply?.ok) {
            statusEl.textContent = `Error: ${reply?.error || "could not start"}`;
            return;
        }

        setRecording(true);
        setReset(false);
        statusEl.textContent = "Starting…";
    } catch (error) {
        // Chrome refuses tabs it was never invoked on; say so instead of freezing.
        statusEl.textContent = `Error: ${error.message || error}`;
    } finally {
        capturePending = false;
        toggleEl.disabled = false;
    }
}

async function restoreLanguage() {
    try {
        const { language } = await chrome.storage.session.get("language");
        if (languageEl && LANGUAGES[language]) languageEl.value = language;
    } catch {
        // storage unavailable: keep the English default
    }
}

languageEl?.addEventListener("change", () => {
    void saveLanguage(languageEl.value);
});

// Written straight from the panel so the selection survives worker eviction;
// each start also carries the language, so a lost write cannot change it.
async function saveLanguage(language) {
    try {
        await chrome.storage.session.set({ [LANGUAGE_KEY]: language });
    } catch (error) {
        console.error("EchoScribe language save failed:", error.message);
        statusEl.textContent = "Language not saved; reload the extension";
    }
}

chrome.runtime.onMessage.addListener((message) => {
    if (message?.target !== "panel") return;
    if (message.tabId != null && message.tabId !== panelTabId) return;

    if (message.type === "STATUS") {
        setStatus(message);
    } else if (message.type === "SEGMENT") {
        appendSegment(message.start, message.text, message.replayFrom);
    }
});

chrome.tabs.onActivated?.addListener(({ tabId, windowId }) => {
    if (panelWindowId == null || windowId !== panelWindowId) return;
    panelTabId = tabId;
    resetView();
    void syncState();
});

function setStatus({ state, title, course, message, language, model, device, compute, clock }) {
    setRecording(state === "recording" || state === "reconnecting");
    setReset(state !== "recording" && state !== "reconnecting");

    if (state === "recording" || state === "reconnecting") {
        showMeta({ title, course });
    } else {
        clearMeta();
    }

    if (language) sessionLanguage = language;
    if (model) sessionModel = model;
    if (device) sessionDevice = device;
    if (compute) sessionCompute = compute;
    if (clock) sessionClock = clock;

    if (state === "recording") {
        statusEl.textContent = recordingLabel();
    } else if (state === "reconnecting") {
        statusEl.textContent = "Reconnecting…";
    } else if (state === "error") {
        statusEl.textContent = `Error: ${message || "capture stopped"}`;
        sessionLanguage = "";
        sessionModel = "";
        sessionDevice = "";
        sessionCompute = "";
        sessionClock = "";
    } else {
        statusEl.textContent = "Stopped";
        sessionLanguage = "";
        sessionModel = "";
        sessionDevice = "";
        sessionCompute = "";
        sessionClock = "";
    }
}

function recordingLabel() {
    if (!sessionLanguage || !sessionModel) {
        return "Recording";
    }

    const chosen = languageEl?.value;
    if (chosen && chosen !== sessionLanguage) {
        return `Server is using ${LANGUAGES[sessionLanguage] || sessionLanguage}, not ${
            LANGUAGES[chosen] || chosen
        }`;
    }

    const suffix =
        sessionDevice === "cuda" && sessionCompute
            ? ` · GPU ${sessionCompute}`
            : sessionDevice
              ? " · CPU"
              : "";
    const clock =
        sessionClock === "video" || sessionClock === "session" ? ` · ${sessionClock}` : "";
    return `Recording · ${LANGUAGES[sessionLanguage] || sessionLanguage} · ${sessionModel}${suffix}${clock}`;
}

function appendSegment(start, text, replayFrom) {
    if (!text) return;

    if (emptyEl) {
        emptyEl.remove();
        emptyEl = null;
    }

    const atBottom =
        transcriptEl.scrollHeight - transcriptEl.scrollTop - transcriptEl.clientHeight < 40;

    const row = document.createElement("p");
    row.className = "segment";

    const time = document.createElement("span");
    time.className = "time";
    time.textContent = formatTime(start);

    const body = document.createElement("span");
    if (sessionLanguage) body.lang = sessionLanguage;
    body.textContent = text;

    row.append(time);
    if (replayFrom != null) {
        const replay = document.createElement("span");
        replay.className = "replay";
        replay.textContent = `(replay from ${formatTime(replayFrom)}) `;
        row.append(replay);
    }
    row.append(body);
    transcriptEl.append(row);

    if (atBottom) {
        transcriptEl.scrollTop = transcriptEl.scrollHeight;
    }

    if (statusEl.textContent === "Idle" || statusEl.textContent === "Stopped") {
        statusEl.textContent = "Recording";
    }
}

function formatTime(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const hours = String(Math.floor(total / 3600)).padStart(2, "0");
    const minutes = String(Math.floor((total % 3600) / 60)).padStart(2, "0");
    const secs = String(total % 60).padStart(2, "0");
    return `${hours}:${minutes}:${secs}`;
}