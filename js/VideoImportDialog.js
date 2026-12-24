// the progress of a video import; returns { update, isCancelled, close }
export function showVideoImportProgress() {
  const overlay = document.getElementById('videoImportModal');
  const bar = document.getElementById('videoImportProgressBar');
  const label = document.getElementById('videoImportProgressLabel');
  const stopBtn = document.getElementById('videoImportStopBtn');
  overlay.classList.add('open');
  bar.style.width = '0%';
  label.textContent = 'Импорт… 0%';

  let cancelled = false;
  const onStop = () => { cancelled = true; label.textContent = 'Отмена…'; };
  stopBtn.addEventListener('click', onStop);

  return {
    update(current, total) {
      if (cancelled) return;
      const pct = total > 0 ? Math.round((current / total) * 100) : 0;
      bar.style.width = `${pct}%`;
      label.textContent = `Импорт… ${current}/${total}`;
    },
    isCancelled: () => cancelled,
    close() {
      stopBtn.removeEventListener('click', onStop);
      overlay.classList.remove('open');
    },
  };
}
