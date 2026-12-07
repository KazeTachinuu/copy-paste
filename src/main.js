import './shared.css';
import './style.css';
import { createIcons, Copy, ArrowRight, Sun, Moon, List, QrCode, ImagePlus, Download, X } from 'lucide';
import { createPaste, getPaste, subscribeToPaste, uploadImage } from './api.js';
import { compressImage, toPng, IMAGE_TYPES, MAX_IMAGE_BYTES, MAX_IMAGES } from './image.js';
import { showToast, formatRateLimitMessage } from './ui.js';
import { PASTE, UI } from '../config/constants.js';
import { initThemeToggle } from './theme.js';
import { trackInteraction, cleanupExpiredPastes } from './storage.js';
import { qrSvg } from './qr.js';
import { generateCode } from './code.js';

const mainTextarea = document.getElementById('main-textarea');
const codeDisplayArea = document.getElementById('code-display-area');
const generatedCodeSpan = document.getElementById('generated-code');
const subtleCodeDisplay = document.getElementById('subtle-code-display');
const subtleCodeSpan = document.getElementById('subtle-code');
const copyCodeBtn = document.getElementById('copy-code-btn');
const codeInput = document.getElementById('code-input');
const getTextBtn = document.getElementById('get-text-btn');
const copyTextBtn = document.getElementById('copy-text-btn');
const modeButtons = document.querySelectorAll('.mode-btn');
const widgetLabel = document.getElementById('widget-label');
const floatingWidget = document.querySelector('.floating-widget');
const expireTimeSpan = document.getElementById('expire-time');
const syncStatusSpan = document.getElementById('sync-status');
const qrCodeBtn = document.getElementById('qr-code-btn');
const subtleQrBtn = document.getElementById('subtle-qr-btn');
const qrModal = document.getElementById('qr-modal');
const qrModalSvg = document.getElementById('qr-modal-svg');
const qrModalCode = document.getElementById('qr-modal-code');
const qrModalClose = document.getElementById('qr-modal-close');
const textareaContainer = document.querySelector('.textarea-container');
const imageStrip = document.getElementById('image-strip');
const imageTileTemplate = document.getElementById('image-tile');
const imageInput = document.getElementById('image-input');
const attachImageBtn = document.getElementById('attach-image-btn');

// State
let debounceTimer;
let currentMode = 'quick';
let currentSessionCode = null;
let unsubscribeFromPaste = null;
let lastSyncedText = '';
let localDirty = false;
let currentExpiresAt = null;
let expireTickInterval = null;
// Each is { url, id?, blob? }. id: the server lets this device keep or drop the image
// (own uploads, and every image of a session). blob: only for own uploads.
let images = [];
// { code, key } of the quick paste being composed, so further edits keep its code.
let quickEdit = null;
// Image ids the server holds for that quick paste; saves send the difference.
let savedIds = [];
// Bumped whenever the user moves on to another paste, so work still in flight
// for the previous one (uploads, saves) can tell it is stale.
let composeGen = 0;
let pendingUploads = 0;
// Saves run one at a time: each may depend on what the previous one returned.
let saveQueue = Promise.resolve();

function renderExpireTime() {
    if (!currentExpiresAt) {
        expireTimeSpan.classList.add('hidden');
        return;
    }

    const timeLeft = currentExpiresAt - Date.now();

    if (timeLeft <= 0) {
        expireTimeSpan.textContent = 'Expired';
        expireTimeSpan.classList.remove('hidden');
        clearInterval(expireTickInterval);
        expireTickInterval = null;
        return;
    }

    const totalSeconds = Math.ceil(timeLeft / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    if (hours > 0) {
        expireTimeSpan.textContent = `Expires in ${hours}h ${minutes}m`;
    } else if (minutes > 0) {
        expireTimeSpan.textContent = `Expires in ${minutes}m ${seconds}s`;
    } else {
        expireTimeSpan.textContent = `Expires in ${seconds}s`;
    }
    expireTimeSpan.classList.remove('hidden');
}

function updateExpireTime(expiresAt) {
    currentExpiresAt = expiresAt || null;
    renderExpireTime();

    if (expireTickInterval) {
        clearInterval(expireTickInterval);
        expireTickInterval = null;
    }

    if (currentExpiresAt && currentExpiresAt > Date.now()) {
        expireTickInterval = setInterval(renderExpireTime, 1000);
    }
}

initThemeToggle();
cleanupExpiredPastes();
createIcons({
    icons: { Copy, ArrowRight, Sun, Moon, List, QrCode, ImagePlus, Download, X },
    inTemplates: true,
});

// Check icon SVG for button feedback
const checkIconHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';

// Handle URL parameter for code (from list page)
const urlParams = new URLSearchParams(window.location.search);
const codeFromUrl = urlParams.get('code');
if (codeFromUrl && (codeFromUrl.length === PASTE.CODE_LENGTH || codeFromUrl.length === PASTE.SESSION_CODE_LENGTH)) {
    codeInput.value = codeFromUrl;
    setTimeout(() => retrieveContent(), 100);
}

function resetCompose() {
    quickEdit = null;
    savedIds = [];
    composeGen++;
}

function startRealtimeSync() {
    if (unsubscribeFromPaste) return; // Already subscribed

    // Show sync indicator
    if (syncStatusSpan) {
        syncStatusSpan.textContent = 'Live';
        syncStatusSpan.classList.remove('hidden');
    }

    // Subscribe to real-time updates
    unsubscribeFromPaste = subscribeToPaste(currentSessionCode, (data) => {
        // Ignore if we're not in the right mode or if data is null (paste doesn't exist yet)
        if (currentMode !== 'session' || !currentSessionCode) return;
        if (!data) {
            // Expired or not created yet: either way the server holds no images.
            if (images.length) setImages([]);
            return;
        }

        if (data.text !== lastSyncedText) {
            if (data.text === mainTextarea.value) {
                // Server echoed a value we already hold locally.
                lastSyncedText = data.text;
            } else if (!localDirty) {
                // Genuine remote edit and we're not mid-edit: apply it, preserving the cursor.
                const cursorPosition = mainTextarea.selectionStart;
                const isAtEnd = cursorPosition === mainTextarea.value.length;
                mainTextarea.value = data.text;
                mainTextarea.selectionStart = mainTextarea.selectionEnd = isAtEnd
                    ? mainTextarea.value.length
                    : Math.min(cursorPosition, mainTextarea.value.length);
                lastSyncedText = data.text;
            }
            // else: local edit in flight; our pending save reconciles it, so don't clobber.
        }

        // The server is the source of truth for a session's images.
        if (data.images.map(i => i.url).join() !== images.map(i => i.url).join()) {
            setImages(data.images);
        }

        updateExpireTime(data.expiresAt);
    });
}

function stopRealtimeSync() {
    if (unsubscribeFromPaste) {
        unsubscribeFromPaste();
        unsubscribeFromPaste = null;
    }

    // Hide sync indicator
    if (syncStatusSpan) {
        syncStatusSpan.classList.add('hidden');
    }
}

function switchMode(mode, sessionCode = null) {
    currentMode = mode;
    modeButtons.forEach(b => b.classList.remove('active'));
    document.querySelector(`[data-mode="${mode}"]`).classList.add('active');

    // Stop real-time sync when leaving session mode
    if (mode !== 'session') {
        stopRealtimeSync();
    }

    // Images belong to the paste they were attached to, not to the next mode.
    setImages([]);
    resetCompose();

    if (mode === 'session') {
        widgetLabel.textContent = 'Join Session';
        codeInput.placeholder = 'Enter code';
        codeInput.maxLength = 5;
        getTextBtn.title = 'Join Session';
        mainTextarea.placeholder = 'Start typing to create a live session...';
        codeDisplayArea.classList.add('hidden');

        if (sessionCode) {
            currentSessionCode = sessionCode;
            codeInput.value = sessionCode;
            subtleCodeSpan.textContent = sessionCode;
            subtleCodeDisplay.classList.remove('hidden');
            localDirty = false;
            startRealtimeSync();
        } else {
            subtleCodeDisplay.classList.add('hidden');
            currentSessionCode = null;
            localDirty = false;
        }
    } else {
        widgetLabel.textContent = 'Retrieve Code';
        codeInput.placeholder = 'Enter Code';
        codeInput.maxLength = 4;
        getTextBtn.title = 'Get Text';
        mainTextarea.placeholder = 'Paste text or an image here...';
        codeDisplayArea.classList.add('hidden');
        subtleCodeDisplay.classList.add('hidden');
        currentSessionCode = null;
    }
    syncWidget();
}

// Event Listeners
modeButtons.forEach(btn => {
    btn.addEventListener('click', () => {
        if (btn.dataset.mode !== currentMode) {
            switchMode(btn.dataset.mode);
        }
    });
});

codeInput.addEventListener('input', (e) => {
    // Allow alphanumeric from safe set, convert to uppercase
    e.target.value = e.target.value
        .toUpperCase()
        .replace(/[^23456789ACDEFGHJKLMNPQRSTUVWXYZ]/g, '');
});

mainTextarea.addEventListener('input', () => {
    handleInput();
    syncWidget();
});

widgetLabel.addEventListener('click', () => {
    floatingWidget.classList.remove('collapsed');
    codeInput.focus();
});

copyTextBtn.addEventListener('click', () => {
    const text = mainTextarea.value;
    if (text) {
        navigator.clipboard.writeText(text).then(() => {
            showButtonFeedback(copyTextBtn, true, 'Text copied to clipboard!');
        }).catch(err => {
            console.error('Failed to copy text: ', err);
            showToast('Failed to copy text', 'error');
        });
    } else {
        showToast('No text to copy', 'default');
    }
});

getTextBtn.addEventListener('click', async () => {
    if (currentMode === 'session') {
        // Join a session by code
        const code = codeInput.value.trim();
        if (code.length !== PASTE.SESSION_CODE_LENGTH) {
            showToast('Enter a 5-character session code', 'error');
            return;
        }

        try {
            const data = await getPaste(code);
            currentSessionCode = code;
            mainTextarea.value = data.text || '';
            lastSyncedText = data.text || '';
            localDirty = false;
            subtleCodeSpan.textContent = code;
            subtleCodeDisplay.classList.remove('hidden');
            updateExpireTime(data.expiresAt);
            trackInteraction(code, data.expiresAt, data.createdAt);
            resetCompose();
            setImages(data.images);
            stopRealtimeSync(); // in case another session was open
            startRealtimeSync();
            showToast('Joined session!', 'success');
            codeInput.value = '';
            syncWidget();
        } catch (err) {
            showToast('Session not found', 'error');
        }
    } else {
        retrieveContent();
    }
});

codeInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
        getTextBtn.click();
    }
});

copyCodeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    navigator.clipboard.writeText(generatedCodeSpan.textContent).then(() => {
        showButtonFeedback(copyCodeBtn, true, 'Copied to clipboard!');
    }).catch(() => {
        showToast('Failed to copy', 'error');
    });
});

attachImageBtn.addEventListener('click', () => imageInput.click());
imageInput.addEventListener('change', () => {
    attachImages([...imageInput.files]);
    imageInput.value = '';
});

document.addEventListener('paste', (e) => {
    // Rich copies (spreadsheets, docs) carry text plus a rendering of it: prefer the text.
    if (e.clipboardData.getData('text/plain')) return;
    const files = [...e.clipboardData.files].filter(f => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    attachImages(files);
});

textareaContainer.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    textareaContainer.classList.add('dragging');
});
textareaContainer.addEventListener('dragleave', () => textareaContainer.classList.remove('dragging'));
textareaContainer.addEventListener('drop', (e) => {
    textareaContainer.classList.remove('dragging');
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    attachImages([...e.dataTransfer.files]);
});

qrCodeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openQrModal(generatedCodeSpan.textContent);
});

subtleQrBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openQrModal(subtleCodeSpan.textContent);
});

qrModalClose.addEventListener('click', closeQrModal);
qrModal.addEventListener('click', (e) => {
    if (e.target === qrModal) closeQrModal();
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !qrModal.classList.contains('hidden')) closeQrModal();
});

codeDisplayArea.addEventListener('click', () => {
    codeDisplayArea.classList.add('hidden');
});

subtleCodeDisplay.addEventListener('click', () => {
    const code = subtleCodeSpan.textContent;
    if (code && code !== '----') {
        navigator.clipboard.writeText(code).then(() => {
            showToast('Copied to clipboard!', 'success');
        }).catch(err => {
            console.error('Failed to copy code: ', err);
            showToast('Failed to copy code', 'error');
        });
    }
});




function showButtonFeedback(button, showToastMessage = false, toastMessage = '') {
    if (button.dataset.feedbackActive) return;

    const originalIcon = button.innerHTML;
    button.dataset.feedbackActive = 'true';

    button.innerHTML = checkIconHTML;

    if (showToastMessage && toastMessage) {
        showToast(toastMessage, 'success');
    }

    setTimeout(() => {
        button.innerHTML = originalIcon;
        delete button.dataset.feedbackActive;
    }, UI.FEEDBACK_DURATION);
}

// The code box matters on an empty page; once there is content it only gets in the way.
function syncWidget() {
    const busy = mainTextarea.value.trim() || images.length || currentSessionCode;
    floatingWidget.classList.toggle('collapsed', Boolean(busy));
}

function setImages(next) {
    for (const image of images) {
        if (image.blob && !next.includes(image)) URL.revokeObjectURL(image.url);
    }
    images = next;
    imageStrip.replaceChildren(...images.map(imageTile));
    imageStrip.hidden = !images.length;
    syncWidget();
}

function imageTile(image, index, all) {
    const tile = imageTileTemplate.content.firstElementChild.cloneNode(true);
    tile.querySelector('img').src = image.url;
    tile.querySelector('img').alt = `Attached image ${index + 1} of ${all.length}`;
    tile.querySelector('a').href = image.url;
    const blob = async () => image.blob ?? (await fetch(image.url)).blob();
    const button = (action) => tile.querySelector(`[data-action="${action}"]`);
    for (const action of ['copy', 'download', 'remove']) {
        button(action).setAttribute('aria-label', `${button(action).title} ${index + 1}`);
    }

    button('copy').addEventListener('click', () => {
        // Pass the promise itself: Safari only allows clipboard writes started inside the click.
        navigator.clipboard.write([new ClipboardItem({ 'image/png': blob().then(toPng) })])
            .then(() => showButtonFeedback(button('copy'), true, 'Image copied to clipboard!'))
            .catch(() => showToast('Failed to copy image', 'error'));
    });

    button('download').addEventListener('click', async () => {
        try {
            const file = await blob();
            const url = URL.createObjectURL(file);
            Object.assign(document.createElement('a'), {
                href: url,
                download: `copypaste.${file.type.split('/')[1] || 'png'}`,
            }).click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch {
            showToast('Failed to download image', 'error');
        }
    });

    button('remove').addEventListener('click', () => {
        setImages(images.filter(i => i !== image));
        // Keep keyboard focus in the strip instead of dropping it to the page.
        const next = imageStrip.children[Math.min(index, images.length - 1)];
        (next?.querySelector('[data-action="remove"]') ?? attachImageBtn).focus();
        // A retrieved quick paste isn't ours to edit: removing only hides the image here.
        if (currentMode === 'session') savePaste({ remove: [image.id] });
        else if (image.id) savePaste();
    });

    return tile;
}

async function attachImages(files) {
    files = files.filter(f => IMAGE_TYPES.includes(f.type));
    if (!files.length) {
        showToast('Use PNG, JPEG, WebP or GIF images', 'error');
        return;
    }

    const isSession = currentMode === 'session';
    // Images retrieved from someone else's quick paste don't carry over into a new one.
    if (!isSession && images.some(i => !i.id)) setImages([]);

    const room = MAX_IMAGES - images.length - pendingUploads;
    if (files.length > room) showToast(`A paste holds up to ${MAX_IMAGES} images`, 'error');
    files = files.slice(0, Math.max(0, room));
    if (!files.length) return;

    const gen = composeGen;
    const added = [];
    pendingUploads += files.length;
    attachImageBtn.setAttribute('aria-busy', 'true');
    for (const file of files) {
        let message = 'Could not read that image';
        try {
            const blob = await compressImage(file);
            message = 'Image is too large (5 MB max)';
            if (blob.size > MAX_IMAGE_BYTES) throw new Error(message);
            message = 'Failed to upload image';
            added.push({ id: await uploadImage(blob), blob });
        } catch (err) {
            showToast(err.status === 429 ? formatRateLimitMessage(err.retryAfter) : message, 'error');
        }
    }
    pendingUploads -= files.length;
    if (!pendingUploads) attachImageBtn.removeAttribute('aria-busy');

    // The user moved on to another paste while uploading: these uploads are swept server-side.
    if (gen !== composeGen || !added.length) return;

    if (isSession) {
        // Previews arrive through the live subscription, like on every other device.
        ensureSession();
        await savePaste({ add: added.map(a => a.id) });
    } else {
        setImages([...images, ...added.map(a => ({ ...a, url: URL.createObjectURL(a.blob) }))]);
        await savePaste();
    }
}

// Returns true when it just created the session.
function ensureSession() {
    if (currentSessionCode) return false;
    currentSessionCode = generateCode(PASTE.SESSION_CODE_LENGTH);
    showCodeDisplay(currentSessionCode);
    showToast(`Session created: ${currentSessionCode}`, 'success');
    return true;
}

function openQrModal(code) {
    if (!code || code === '...' || code === '----') return;
    qrModalSvg.innerHTML = qrSvg(`${location.origin}/?code=${code}`);
    qrModalCode.textContent = code;
    qrModal.classList.remove('hidden');
}

function closeQrModal() {
    qrModal.classList.add('hidden');
}

function showCodeDisplay(code, autoHide = true) {
    generatedCodeSpan.textContent = code;
    subtleCodeSpan.textContent = code;
    codeDisplayArea.classList.remove('hidden');
    subtleCodeDisplay.classList.remove('hidden');

    if (autoHide) {
        setTimeout(() => codeDisplayArea.classList.add('hidden'), 5000);
    }
}

function handleInput() {
    const text = mainTextarea.value.trim();
    const isSession = currentMode === 'session';

    // Images are a paste on their own, so clearing their caption still saves.
    if (!text && (isSession || !images.some(i => i.id))) {
        codeDisplayArea.classList.add('hidden');
        // An upload in flight still belongs to this paste: don't abandon it.
        if (!isSession && !pendingUploads) {
            subtleCodeDisplay.classList.add('hidden');
            resetCompose(); // Whatever is typed next starts a new paste.
        }
        return;
    }

    if (isSession) localDirty = true;

    // First keystroke in session mode: create the paste right away so others can join.
    if (isSession && ensureSession()) {
        savePaste();
        return; // Don't debounce the initial save
    }

    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
        savePaste();
    }, UI.DEBOUNCE_DELAY);
}

// change (sessions only): { add, remove } lists of image ids. Quick pastes work theirs out.
function savePaste(change) {
    saveQueue = saveQueue.then(() => doSave(change));
    return saveQueue;
}

async function doSave({ add = [], remove = [] } = {}) {
    const gen = composeGen;
    const text = mainTextarea.value.trim();
    const isSession = currentMode === 'session';

    // Prevent saves when session code hasn't been generated yet
    if (isSession && !currentSessionCode) return;

    // Images retrieved from someone else's quick paste aren't part of a new one.
    if (!isSession && images.some(i => !i.id)) setImages([]);

    const edit = isSession ? undefined : quickEdit ?? undefined;
    const ids = images.map(i => i.id);
    if (!isSession) {
        add = ids.filter(id => !savedIds.includes(id));
        remove = savedIds.filter(id => !ids.includes(id));
    }

    // Nothing to create. An update still goes through: it may be removing the last image.
    const emptied = !isSession && !text && !ids.length;
    if (isSession ? !text && !add.length && !remove.length : emptied && !edit) return;

    if (!isSession && !edit) showCodeDisplay('...', false);

    // Record our own write up front so its realtime echo isn't treated as a remote change.
    if (isSession) lastSyncedText = text;

    try {
        const data = await createPaste({
            text,
            customCode: isSession ? currentSessionCode : null,
            addImages: add,
            removeImages: remove,
            edit,
        });
        if (gen !== composeGen) return;

        if (isSession) {
            // Clean only if nothing new was typed during the round-trip.
            if (mainTextarea.value.trim() === text) localDirty = false;
            if (!unsubscribeFromPaste) {
                startRealtimeSync();
            }
        } else if (emptied) {
            // The paste was emptied: retire its code.
            resetCompose();
            codeDisplayArea.classList.add('hidden');
            subtleCodeDisplay.classList.add('hidden');
            return;
        } else {
            savedIds = ids;
            if (!edit) {
                quickEdit = { code: data.code, key: data.editKey };
                showCodeDisplay(data.code);
            }
        }

        updateExpireTime(data.expiresAt);
        trackInteraction(data.code, data.expiresAt, data.createdAt);
    } catch (err) {
        if (gen !== composeGen) return;

        if (edit && err.status === 404) {
            // The paste timed out while being edited, and its images went with it.
            resetCompose();
            setImages([]);
            subtleCodeDisplay.classList.add('hidden');
            showToast('That code expired', 'default');
            return doSave();
        }

        const message = err.status === 429 ? formatRateLimitMessage(err.retryAfter)
                      : (isSession ? 'Failed to sync' : 'Failed to save');

        // Only log unexpected errors (not rate limits)
        if (err.status !== 429) {
            console.error('Error saving paste:', err);
        }

        showToast(message, 'error');

        // A failed update leaves the existing code valid.
        if (!isSession && !edit) {
            codeDisplayArea.classList.add('hidden');
            subtleCodeDisplay.classList.add('hidden');
        }
    }
}

async function retrieveContent() {
    const code = codeInput.value.trim();
    if (code.length !== PASTE.CODE_LENGTH && code.length !== PASTE.SESSION_CODE_LENGTH) {
        showToast(`Please enter a ${PASTE.CODE_LENGTH} or ${PASTE.SESSION_CODE_LENGTH}-character code`, 'error');
        return;
    }

    const originalBtnContent = getTextBtn.innerHTML;
    getTextBtn.innerHTML = '<div class="spinner"></div>';
    getTextBtn.disabled = true;

    try {
        const data = await getPaste(code);
        updateExpireTime(data.expiresAt);
        trackInteraction(code, data.expiresAt, data.createdAt);

        if (code.length === PASTE.SESSION_CODE_LENGTH) {
            switchMode('session', code);
        } else {
            codeInput.value = '';
        }

        mainTextarea.value = data.text || '';
        lastSyncedText = data.text || '';
        localDirty = false;
        codeDisplayArea.classList.add('hidden');
        setImages(data.images);
        resetCompose();
        syncWidget();

        if (code.length === PASTE.CODE_LENGTH && data.text) {
            try {
                await navigator.clipboard.writeText(data.text);
                showToast('Retrieved and copied to clipboard!', 'success');
                return;
            } catch {}
        }
        showToast('Content retrieved!', 'success');
    } catch (err) {
        if (err.status === 429) {
            showToast(formatRateLimitMessage(err.retryAfter), 'error');
        } else if (err.status === 404) {
            showToast('Code not found or expired', 'error');
        } else {
            console.error('Error retrieving paste:', err);
            showToast('Failed to retrieve content', 'error');
        }
    } finally {
        getTextBtn.innerHTML = originalBtnContent;
        getTextBtn.disabled = false;
    }
}
