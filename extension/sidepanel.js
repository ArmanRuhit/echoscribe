const statusEl = document.querySelector("#status");
const transcriptEl = document.querySelector("#transcript");
const languageEl = document.querySelector("#language");
const toggleEl = document.querySelector("#toggle");
const muteEl = document.querySelector("#mute");
const resetEl = document.querySelector("#reset");
const courseRow = document.querySelector("#course-row");
const videoRow = document.querySelector("#video-row");
const courseEl = document.querySelector("#course");
const videoEl = document.querySelector("#video");
let emptyEl = transcriptEl.querySelector(".empty");

const LANGUAGES = { en: "English", hi: "Hindi" };
const LANGUAGE_KEY = "language";
let recording = false;
let playbackMuted = false;
let sessionLanguage = "";
let sessionModel = "";
let sessionDevice = "";
let sessionCompute = "";
let sessionClock = "";

void restoreLanguage();
void syncState();

// The panel outlives capture, so ask the worker instead of trusting the last message.
async function syncState() {
    try {
        const reply = await chrome.runtime.sendMessage({ target: "background", type: "STATE" });
        setRecording(Boolean(reply?.capturing));
        if (reply?.capturing) {
            // A reopened panel gets no STATUS replay, so ask the capture for the names.
            const info = await chrome.runtime.sendMessage({ target: "offscreen", type: "INFO" });
            if (info) {
                showMeta(info);
                setPlaybackMuted(Boolean(info.muted));
            }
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

muteEl?.addEventListener("click", () => {
    void togglePlaybackMute();
});

async function togglePlaybackMute() {
    const next = !playbackMuted;
    setPlaybackMuted(next);
    try {
        const reply = await chrome.runtime.sendMessage({ target: "offscreen", type: "MUTE", muted: next });
        if (reply?.muted != null) setPlaybackMuted(reply.muted);
    } catch (error) {
        setPlaybackMuted(!next);
        console.error(`sendMessage: ${error.message || error}`);
    }
}

// Reset is only useful once a session has ended; it clears the panel, never the file.
function setReset(available) {
    if (resetEl) resetEl.disabled = !available;
}

resetEl?.addEventListener("click", () => {
    transcriptEl.replaceChildren();
    emptyEl = document.createElement("p");
    emptyEl.className = "empty";
    emptyEl.textContent = "Play a lecture in this tab, then press Start.";
    transcriptEl.append(emptyEl);
    setReset(false);
});

toggleEl?.addEventListener("click", () => {
    void toggleCapture();
});

async function toggleCapture() {
    toggleEl.disabled = true;
    try {
        if (recording) {
            // The panel is the only place that stops now; flip the label first
            // so a closed offscreen document cannot leave a dead Stop button.
            setRecording(false);
            setReset(true);
            await chrome.runtime.sendMessage({ target: "offscreen", type: "STOP" });
            return;
        }

        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const reply = await chrome.runtime.sendMessage({
            target: "background",
            type: "START",
            tabId: tab?.id,
            language: languageEl?.value || "en"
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

    if (message.type === "STATUS") {
        setStatus(message);
    } else if (message.type === "SEGMENT") {
        appendSegment(message.start, message.text, message.replayFrom);
    }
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