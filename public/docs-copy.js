'use strict';

for (const button of document.querySelectorAll('[data-copy]')) {
    button.addEventListener('click', () => {
        const source = button.closest('.card')?.querySelector('[data-copy-source]') || document.querySelector('[data-copy-source]');
        const label = button.querySelector('[data-copy-label]');
        if (!source || !navigator.clipboard) return;
        navigator.clipboard.writeText(source.textContent).then(() => {
            button.dataset.copied = 'true';
            if (label) label.textContent = 'Copied';
            setTimeout(() => {
                delete button.dataset.copied;
                if (label) label.textContent = button.dataset.copyLabel || 'Copy the command';
            }, 2000);
        }, () => {});
    });
}
