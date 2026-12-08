/**
 * Feedback Widget Logic
 * Handles open/close, draft preservation, keyboard shortcuts, and submission
 * Moved from dashboard.js to support global top-bar placement
 */
document.addEventListener('DOMContentLoaded', () => {
    initializeFeedbackWidget();
});

function initializeFeedbackWidget() {
    const triggerBtn = document.getElementById('feedbackTriggerBtn');
    const closeBtn = document.getElementById('feedbackCloseBtn');
    const panel = document.getElementById('feedbackPanel');
    const textarea = document.getElementById('feedbackTextarea');
    const charCount = document.getElementById('feedbackCharCount');
    const sendBtn = document.getElementById('feedbackSendBtn');
    const loveBtn = document.getElementById('feedbackLoveBtn');
    const successEl = document.getElementById('feedbackSuccess');
    const imageInput = document.getElementById('feedbackImageInput');
    const imageName = document.getElementById('feedbackImageName');
    const imageClear = document.getElementById('feedbackImageClear');
    const imagePreview = document.getElementById('feedbackImagePreview');
    const imageThumb = document.getElementById('feedbackImageThumb');
    const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
    const IMAGE_MAX_BYTES = 5_000_000;

    if (!triggerBtn || !panel || !textarea || !sendBtn || !loveBtn) {
        console.warn('Feedback widget elements not found');
        return;
    }

    const DRAFT_STORAGE_KEY = 'feedback_draft';
    let isSubmitting = false;
    let selectedImage = null;
    let thumbUrl = null;
    const imageTip = panel.querySelector ? panel.querySelector('.feedback-image-tip') : null;
    const imageTipText = imageTip ? imageTip.textContent : '';

    // Briefly replace the anonymity hint with an error, then restore it.
    let hintTimer = null;
    const hintEl = panel.querySelector ? panel.querySelector('.feedback-panel-hint') : null;
    const hintText = hintEl ? hintEl.textContent : '';
    function showHintError(text) {
        if (!hintEl) return;
        clearTimeout(hintTimer);
        hintEl.textContent = text;
        hintEl.style.color = '#f87171';
        hintTimer = setTimeout(() => {
            hintEl.textContent = hintText;
            hintEl.style.color = '';
        }, 4000);
    }

    function clearImage() {
        selectedImage = null;
        if (imageInput) imageInput.value = '';
        if (imageName) imageName.textContent = '';
        if (thumbUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) URL.revokeObjectURL(thumbUrl);
        thumbUrl = null;
        if (imageThumb) imageThumb.removeAttribute('src');
        imagePreview?.classList.add('hidden');
        imageClear?.classList.add('hidden');
        updateSendButtonState();
    }

    // Shared by the file picker, paste and drop. Returns true when accepted.
    function setImage(file) {
        if (!file) return false;
        if (!IMAGE_TYPES.includes(file.type) || file.size > IMAGE_MAX_BYTES) {
            showHintError('Choose one PNG, JPEG, WebP, or GIF image up to 5MB.');
            return false;
        }
        clearImage();
        selectedImage = file;
        if (imageName) imageName.textContent = file.name || 'Screenshot';
        if (imageThumb && typeof URL !== 'undefined' && URL.createObjectURL) {
            thumbUrl = URL.createObjectURL(file);
            imageThumb.src = thumbUrl;
        }
        imagePreview?.classList.remove('hidden');
        imageClear?.classList.remove('hidden');
        updateSendButtonState();
        return true;
    }

    // Clipboard screenshots arrive as "image.png"; give them a useful name.
    function namedScreenshot(file) {
        if (file.name && file.name !== 'image.png') return file;
        try {
            const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
            const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
            return new File([file], `screenshot-${stamp}.${ext}`, { type: file.type });
        } catch (_) {
            return file;
        }
    }

    function imageFromList(items) {
        for (const item of Array.from(items || [])) {
            const file = typeof item.getAsFile === 'function'
                ? (item.kind === 'file' ? item.getAsFile() : null)
                : item;
            if (file && /^image\//.test(file.type || '')) return file;
        }
        return null;
    }

    // Restore draft from localStorage
    const savedDraft = localStorage.getItem(DRAFT_STORAGE_KEY);
    if (savedDraft) {
        textarea.value = savedDraft;
        updateCharCount();
        updateSendButtonState();
    }

    // Toggle panel open/close
    function openPanel() {
        panel.classList.add('is-open');
        panel.classList.remove('hidden'); // Ensure it's visible
        triggerBtn.classList.add('is-active');
        setTimeout(() => {
            textarea.focus();
        }, 100);
    }

    function closePanel() {
        panel.classList.remove('is-open');
        panel.classList.add('hidden'); // Hide it
        triggerBtn.classList.remove('is-active');
    }

    function isOpen() {
        return panel.classList.contains('is-open');
    }

    // Update character count
    function updateCharCount() {
        if (charCount) {
            charCount.textContent = textarea.value.length;
        }
    }

    // Update send button enabled state. An image still needs a few words.
    function updateSendButtonState() {
        const hasContent = textarea.value.trim().length > 0;
        sendBtn.disabled = !hasContent || isSubmitting;
        if (imageTip) imageTip.textContent = selectedImage && !hasContent ? 'Add a few words about the image to send it.' : imageTipText;
    }

    // Save draft to localStorage
    function saveDraft() {
        const content = textarea.value;
        if (content.trim()) {
            localStorage.setItem(DRAFT_STORAGE_KEY, content);
        } else {
            localStorage.removeItem(DRAFT_STORAGE_KEY);
        }
    }

    // Clear draft
    function clearDraft() {
        localStorage.removeItem(DRAFT_STORAGE_KEY);
        textarea.value = '';
        updateCharCount();
        updateSendButtonState();
        clearImage();
    }

    // Show success state
    function showSuccess() {
        if (successEl) {
            successEl.classList.remove('hidden');
        }
        // Auto-collapse after 1.5 seconds
        setTimeout(() => {
            if (successEl) {
                successEl.classList.add('hidden');
            }
            closePanel();
        }, 1500);
    }

    // Submit feedback
    async function submitFeedback(kind) {
        if (isSubmitting) return;

        const message = kind === 'feedback' ? textarea.value.trim() : null;

        // Validate for feedback kind
        if (kind === 'feedback' && !message) {
            return;
        }

        isSubmitting = true;
        sendBtn.disabled = true;

        try {
            const body = new FormData();
            body.append('kind', kind);
            if (message) body.append('message', message);
            body.append('pageUrl', window.location.href);
            if (selectedImage) body.append('image', selectedImage, selectedImage.name);
            const post = () => fetch('/api/user/feedback', {
                method: 'POST',
                headers: {
                    'X-CSRF-Token': window.csrfToken || ''
                },
                body
            });
            let response = await post();
            // A page left open for a long time can hold an old security token.
            // The server rejects it before saving anything, so get a fresh
            // token and send once more instead of losing the feedback.
            if (response.status === 403) {
                const data = await response.clone().json().catch(() => null);
                if (String(data?.error?.code || '').startsWith('CSRF_TOKEN')) {
                    const fresh = await fetch('/csrf-token', { credentials: 'same-origin', cache: 'no-store' }).catch(() => null);
                    const token = fresh?.ok ? (await fresh.json().catch(() => null))?.csrfToken : null;
                    if (token) {
                        window.csrfToken = token;
                        response = await post();
                    }
                }
            }

            if (response.ok) {
                clearDraft();
                showSuccess();
            } else {
                let errorMessage = 'Failed to send feedback. Please try again.';
                try {
                    const data = await response.json();
                    console.error('Feedback submission failed:', data);
                    errorMessage = data.error?.message || errorMessage;
                } catch {
                    console.error('Feedback submission failed with status:', response.status);
                }
                showHintError(errorMessage);
            }
        } catch (error) {
            console.error('Feedback submission error:', error);
            showHintError('Network error. Please check your connection and try again.');
        } finally {
            isSubmitting = false;
            updateSendButtonState();
        }
    }

    // Event listeners
    triggerBtn.addEventListener('click', (e) => {
        e.stopPropagation(); // Prevent immediate close by document listener
        if (isOpen()) {
            closePanel();
        } else {
            openPanel();
        }
    });

    if (closeBtn) {
        closeBtn.addEventListener('click', closePanel);
    }

    // Click outside to close
    document.addEventListener('click', (e) => {
        if (isOpen() && !panel.contains(e.target) && !triggerBtn.contains(e.target)) {
            closePanel();
        }
    });

    // Keyboard shortcuts
    document.addEventListener('keydown', (e) => {
        if (!isOpen()) return;

        // Escape to close
        if (e.key === 'Escape') {
            e.preventDefault();
            closePanel();
            return;
        }

        // Cmd/Ctrl+Enter to send
        if (!e.isComposing && (e.metaKey || e.ctrlKey) && e.key === 'Enter' && textarea === document.activeElement) {
            e.preventDefault();
            if (!sendBtn.disabled) {
                submitFeedback('feedback');
            }
        }
    });

    // Textarea events
    textarea.addEventListener('input', () => {
        updateCharCount();
        updateSendButtonState();
        saveDraft();
    });

    imageInput?.addEventListener('change', () => {
        const file = imageInput.files?.[0] || null;
        if (!file) return clearImage();
        if (!setImage(file)) clearImage();
    });
    imageClear?.addEventListener('click', clearImage);

    // Paste a screenshot straight into the text box. Mixed clipboards that
    // also carry text (copied from a document) keep the normal text paste.
    textarea.addEventListener('paste', (e) => {
        const data = e.clipboardData;
        if (!data) return;
        const file = imageFromList(data.items) || imageFromList(data.files);
        if (!file) return;
        const types = Array.from(data.types || []);
        if (types.includes('text/plain') && (data.getData('text/plain') || '').trim()) return;
        e.preventDefault();
        setImage(namedScreenshot(file));
    });

    // Drop an image anywhere on the panel.
    const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
    panel.addEventListener('dragover', (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        panel.classList.add('is-dragover');
    });
    panel.addEventListener('dragleave', (e) => {
        if (!e.relatedTarget || !panel.contains(e.relatedTarget)) panel.classList.remove('is-dragover');
    });
    panel.addEventListener('drop', (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        panel.classList.remove('is-dragover');
        const file = imageFromList(e.dataTransfer.files);
        if (file) setImage(file);
        else showHintError('Choose one PNG, JPEG, WebP, or GIF image up to 5MB.');
    });

    // Send button
    sendBtn.addEventListener('click', () => {
        submitFeedback('feedback');
    });

    // Love button
    loveBtn.addEventListener('click', () => {
        submitFeedback('love');
    });
}
