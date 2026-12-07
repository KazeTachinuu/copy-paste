import './shared.css';
import './style.css';
import { createIcons, Copy, ArrowRight, Sun, Moon, List, QrCode, ImagePlus, Download, X } from 'lucide';
import { createPaste, getPaste, subscribeToPaste, uploadImage } from './api.js';
import { compressImage, toPng, IMAGE_TYPES, MAX_IMAGE_BYTES } from './image.js';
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
const imagePreview = document.getElementById('image-preview');
const previewImg = document.getElementById('preview-img');
const imageInput = document.getElementById('image-input');
const attachImageBtn = document.getElementById('attach-image-btn');
const copyImageBtn = document.getElementById('copy-image-btn');
const downloadImageBtn = document.getElementById('download-image-btn');
const removeImageBtn = document.getElementById('remove-image-btn');

// State
let debounceTimer;
let currentMode = 'quick';
let currentSessionCode = null;
let unsubscribeFromPaste = null;
let lastSyncedText = '';
let localDirty = false;
let currentExpiresAt = null;
let expireTickInterval = null;
// { url, blob?, id? }: id and blob are set only for an image this device uploaded.
let currentImage = null;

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
    icons: { Copy, ArrowRight, Sun, Moon, List, QrCode, ImagePlus, Download, X }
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
        if (!data || currentMode !== 'session' || !currentSessionCode) return;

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

    // Images are Quick Paste only
    attachImageBtn.hidden = mode === 'session';
    if (mode === 'session') setImage(null);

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
    if (imageInput.files[0]) attachImage(imageInput.files[0]);
    imageInput.value = '';
});

document.addEventListener('paste', (e) => {
    // Rich copies (spreadsheets, docs) carry text plus a rendering of it: prefer the text.
    if (e.clipboardData.getData('text/plain')) return;
    const file = [...e.clipboardData.files].find(f => f.type.startsWith('image/'));
    if (!file) return;
    e.preventDefault();
    attachImage(file);
});

textareaContainer.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    textareaContainer.classList.add('dragging');
});
textareaContainer.addEventListener('dragleave', () => textareaContainer.classList.remove('dragging'));
textareaContainer.addEventListener('drop', (e) => {
    textareaContainer.classList.remove('dragging');
    const file = e.dataTransfer.files[0];
    if (!file) return;
    e.preventDefault();
    attachImage(file);
});

copyImageBtn.addEventListener('click', () => {
    // Pass the promise itself: Safari only allows clipboard writes started inside the click.
    navigator.clipboard.write([new ClipboardItem({ 'image/png': imageBlob().then(toPng) })])
        .then(() => showButtonFeedback(copyImageBtn, true, 'Image copied to clipboard!'))
        .catch(() => showToast('Failed to copy image', 'error'));
});

downloadImageBtn.addEventListener('click', async () => {
    try {
        const blob = await imageBlob();
        const url = URL.createObjectURL(blob);
        Object.assign(document.createElement('a'), {
            href: url,
            download: `copypaste.${blob.type.split('/')[1] || 'png'}`,
        }).click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
        showToast('Failed to download image', 'error');
    }
});

removeImageBtn.addEventListener('click', () => setImage(null));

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
    const busy = mainTextarea.value.trim() || currentImage || currentSessionCode;
    floatingWidget.classList.toggle('collapsed', Boolean(busy));
}

function setImage(image) {
    if (currentImage?.blob) URL.revokeObjectURL(currentImage.url);
    currentImage = image;
    imagePreview.hidden = !image;
    if (image) previewImg.src = image.url;
    else previewImg.removeAttribute('src');
    syncWidget();
}

async function imageBlob() {
    return currentImage.blob ?? (await fetch(currentImage.url)).blob();
}

async function attachImage(file) {
    if (currentMode !== 'quick') {
        showToast('Images work in Quick Paste only', 'default');
        return;
    }
    if (!IMAGE_TYPES.includes(file.type)) {
        showToast('Use a PNG, JPEG, WebP or GIF image', 'error');
        return;
    }

    clearTimeout(debounceTimer);
    showCodeDisplay('...', false);

    let message = 'Could not read that image';
    try {
        const blob = await compressImage(file);
        message = 'Image is too large (5 MB max)';
        if (blob.size > MAX_IMAGE_BYTES) throw new Error(message);
        message = 'Failed to upload image';
        const id = await uploadImage(blob);
        setImage({ id, blob, url: URL.createObjectURL(blob) });
    } catch (err) {
        showToast(err.status === 429 ? formatRateLimitMessage(err.retryAfter) : message, 'error');
        codeDisplayArea.classList.add('hidden');
        subtleCodeDisplay.classList.add('hidden');
        return;
    }
    await savePaste();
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

    // An attached image is a paste on its own, so clearing its caption still saves.
    if (!text && !currentImage?.id) {
        codeDisplayArea.classList.add('hidden');
        if (currentMode === 'quick') {
            subtleCodeDisplay.classList.add('hidden');
        }
        return;
    }

    if (currentMode === 'session') localDirty = true;

    // Auto-generate session code if in session mode and no code exists
    if (currentMode === 'session' && !currentSessionCode) {
        currentSessionCode = generateCode(PASTE.SESSION_CODE_LENGTH);
        showCodeDisplay(currentSessionCode);
        showToast(`Session created: ${currentSessionCode}`, 'success');

        // Create paste immediately so others can join right away
        savePaste();
        return; // Don't debounce the initial save
    }

    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
        savePaste();
    }, UI.DEBOUNCE_DELAY);
}

async function savePaste() {
    const text = mainTextarea.value.trim();
    const isSession = currentMode === 'session';

    // A retrieved image belongs to someone else's paste; it isn't part of a new one.
    if (!isSession && currentImage && !currentImage.id) setImage(null);
    const imageId = isSession ? undefined : currentImage?.id;
    if (!text && !imageId) return;

    const customCode = isSession ? currentSessionCode : null;

    // Prevent saves when session code hasn't been generated yet
    if (isSession && !currentSessionCode) return;

    // Show loading state for quick paste
    if (!isSession) {
        showCodeDisplay('...', false);
    }

    // Record our own write up front so its realtime echo isn't treated as a remote change.
    if (isSession) lastSyncedText = text;

    try {
        const data = await createPaste({ text, customCode, imageId });

        if (isSession) {
            // Clean only if nothing new was typed during the round-trip.
            if (mainTextarea.value.trim() === text) localDirty = false;
            if (!unsubscribeFromPaste) {
                startRealtimeSync();
            }
        } else {
            showCodeDisplay(data.code);
        }

        updateExpireTime(data.expiresAt);
        trackInteraction(data.code, data.expiresAt, data.createdAt);
    } catch (err) {
        const message = err.status === 429 ? formatRateLimitMessage(err.retryAfter)
                      : (isSession ? 'Failed to sync' : 'Failed to save');

        // Only log unexpected errors (not rate limits)
        if (err.status !== 429) {
            console.error('Error saving paste:', err);
        }

        showToast(message, 'error');

        if (!isSession) {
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
        setImage(data.imageUrl ? { url: data.imageUrl } : null);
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
        } else if (err.message && (err.message.includes('not found') || err.message.includes('expired'))) {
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
