export function openExportDialog() {
  const overlay = document.getElementById('exportModal');
  const choiceView = document.getElementById('exportChoiceView');
  const progressView = document.getElementById('exportProgressView');
  const pngBtn = document.getElementById('exportPngBtn');
  const pngClearBtn = document.getElementById('exportPngClearBtn');
  const mp4Btn = document.getElementById('exportMp4Btn');
  const uhdBtn = document.getElementById('exportMp4UhdBtn');
  const backupBtn = document.getElementById('exportBackupBtn');
  const apngBtn = document.getElementById('exportApngBtn');
  const zipBtn = document.getElementById('exportZipBtn');
  const cancelBtn = document.getElementById('exportCancelBtn');

  choiceView.style.display = '';
  progressView.style.display = 'none';
  overlay.classList.add('open');

  return new Promise(resolve => {
    function finish(result) {
      pngBtn.removeEventListener('click', onPng);
      pngClearBtn.removeEventListener('click', onPngClear);
      mp4Btn.removeEventListener('click', onMp4);
      uhdBtn.removeEventListener('click', onUhd);
      backupBtn.removeEventListener('click', onBackup);
      apngBtn.removeEventListener('click', onApng);
      zipBtn.removeEventListener('click', onZip);
      cancelBtn.removeEventListener('click', onCancel);
      resolve(result);
    }
    function onPng() { finish('png'); }
    function onPngClear() { finish('png-transparent'); }
    function onMp4() { finish('mp4'); }
    function onUhd() { finish('mp4-4k'); }
    function onBackup() { finish('backup'); }
    function onApng() { finish('apng'); }
    function onZip() { finish('zip'); }
    function onCancel() { overlay.classList.remove('open'); finish(null); }
    pngBtn.addEventListener('click', onPng);
    pngClearBtn.addEventListener('click', onPngClear);
    mp4Btn.addEventListener('click', onMp4);
    uhdBtn.addEventListener('click', onUhd);
    backupBtn.addEventListener('click', onBackup);
    apngBtn.addEventListener('click', onApng);
    zipBtn.addEventListener('click', onZip);
    cancelBtn.addEventListener('click', onCancel);
  });
}

export function showExportProgress(label) {
  document.getElementById('exportModal').classList.add('open');
  document.getElementById('exportReadyView').style.display = 'none';
  document.querySelector('#exportProgressView .export-progress-track').style.display = '';
  document.getElementById('exportChoiceView').style.display = 'none';
  const progressView = document.getElementById('exportProgressView');
  progressView.style.display = '';
  document.getElementById('exportProgressLabel').textContent = label;
  document.getElementById('exportProgressBar').style.width = '0%';
}

export function updateExportProgress(current, total, label = 'Кодирование…') {
  const pct = total > 0 ? Math.round((current / total) * 100) : 0;
  document.getElementById('exportProgressBar').style.width = `${pct}%`;
  document.getElementById('exportProgressLabel').textContent = `${label} ${pct}%`;
}

export function hideExportDialog() {
  document.getElementById('exportModal').classList.remove('open');
}

// the file is made but the phone wanted a fresh tap to share it: a button
// for that; resolves true once tapped (then call share from it), false if closed
export function askToShare(label) {
  document.getElementById('exportModal').classList.add('open');
  document.getElementById('exportChoiceView').style.display = 'none';
  document.getElementById('exportProgressView').style.display = '';
  document.getElementById('exportProgressLabel').textContent = label;
  document.querySelector('#exportProgressView .export-progress-track').style.display = 'none';
  const ready = document.getElementById('exportReadyView');
  ready.style.display = '';
  const shareBtn = document.getElementById('exportShareBtn');
  const closeBtn = document.getElementById('exportReadyCloseBtn');
  return new Promise(resolve => {
    const done = v => {
      shareBtn.removeEventListener('click', onShare);
      closeBtn.removeEventListener('click', onClose);
      ready.style.display = 'none';
      resolve(v);
    };
    const onShare = () => done(true);
    const onClose = () => done(false);
    shareBtn.addEventListener('click', onShare);
    closeBtn.addEventListener('click', onClose);
  });
}
