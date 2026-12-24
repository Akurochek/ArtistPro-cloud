import { listProjects, getProject, deleteProject, putProject, duplicateProject, collectGarbage } from './Storage.js';
import { dlog, perf } from './DebugLog.js';
import { openNewCanvasDialog } from './NewCanvasDialog.js';
import { setIcon } from './Icons.js';
import { showExportProgress, updateExportProgress, hideExportDialog, askToShare } from './ExportDialog.js';

const homeScreenEl = document.getElementById('homeScreen');
const appEl = document.getElementById('app');
const newProjectBtn = document.getElementById('newProjectBtn');
const importProjectBtn = document.getElementById('importProjectBtn');
const backupAllBtn = document.getElementById('backupAllBtn');
const importProjectInput = document.getElementById('importProjectInput');
const projectsGridEl = document.getElementById('projectsGrid');
const projectsEmptyEl = document.getElementById('projectsEmpty');

let activeThumbURLs = [];

function thumbURL(blob) {
  const url = URL.createObjectURL(blob);
  activeThumbURLs.push(url);
  return url;
}

// the phone's projects as cards; resolves with what was done next
function renderProjectsAndWait(projects) {
  activeThumbURLs.forEach(u => URL.revokeObjectURL(u));
  activeThumbURLs = [];

  projectsGridEl.innerHTML = '';
  backupAllBtn.style.display = projects.length ? '' : 'none';
  projectsEmptyEl.style.display = projects.length === 0 ? '' : 'none';

  return new Promise(resolve => {
    function settle(action) {
      newProjectBtn.removeEventListener('click', onNew);
      backupAllBtn.removeEventListener('click', onBackupAll);
      importProjectBtn.removeEventListener('click', onImportClick);
      importProjectInput.removeEventListener('change', onImportFile);
      resolve(action);
    }
    function onNew() { settle({ type: 'new' }); }
    function onBackupAll() { settle({ type: 'backup-all', projects }); }
    function onImportClick() { importProjectInput.click(); }
    function onImportFile(e) {
      const file = e.target.files[0];
      e.target.value = '';
      if (file) settle({ type: 'import', file });
    }
    newProjectBtn.addEventListener('click', onNew);
    backupAllBtn.addEventListener('click', onBackupAll);
    importProjectBtn.addEventListener('click', onImportClick);
    importProjectInput.addEventListener('change', onImportFile);

    for (const project of projects) {
      const card = document.createElement('div');
      card.className = 'project-card';

      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'thumb-wrap';
      if (project.thumbnail) {
        const img = document.createElement('img');
        img.src = thumbURL(project.thumbnail);
        thumbWrap.appendChild(img);
      }

      const info = document.createElement('div');
      info.className = 'project-info';
      const nameEl = document.createElement('div');
      nameEl.className = 'project-name';
      nameEl.textContent = project.name || 'Без названия';
      const dateEl = document.createElement('div');
      dateEl.className = 'project-date';
      dateEl.textContent = new Date(project.updatedAt).toLocaleDateString('ru-RU');
      info.appendChild(nameEl);
      info.appendChild(dateEl);

      const delBtn = document.createElement('button');
      delBtn.className = 'project-delete';
      delBtn.title = 'Удалить';
      setIcon(delBtn, 'x');
      delBtn.addEventListener('click', e => {
        e.stopPropagation();
        settle({ type: 'delete', project });
      });
      const copyBtn = document.createElement('button');
      copyBtn.className = 'project-copy';
      copyBtn.title = 'Копия проекта';
      setIcon(copyBtn, 'copy');
      copyBtn.addEventListener('click', e => {
        e.stopPropagation();
        settle({ type: 'copy', project });
      });
      card.appendChild(thumbWrap);
      card.appendChild(info);
      card.appendChild(delBtn);
      card.appendChild(copyBtn);

      card.addEventListener('click', () => settle({ type: 'open', project }));
      projectsGridEl.appendChild(card);
    }
  });
}

// every project into one file, handed over (share sheet / download)
async function backupAll(projects) {
  showExportProgress('Собираю проекты… 0%');
  try {
    const t0 = performance.now();
    const [{ exportAllProjects }, { shareOrDownload }] = await Promise.all([import('./ProjectBackup.js'), import('./VideoExport.js')]);
    const { blob, count, failed } = await exportAllProjects(projects, getProject, (n, total) => updateExportProgress(n, total, 'Собираю проекты…'));
    const mb = (blob.size / 1048576).toFixed(1);
    perf('backup-all', t0, { count, failed: failed.length, mb: +mb });
    if (failed.length) alert(`Не удалось прочитать, в бэкап не вошли: ${failed.join(', ')}`);
    if (!count) return;
    const d = new Date();
    const day = [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(v => String(v).padStart(2, '0')).join('-');
    // (the phone only shares right after a tap — hence the button)
    while (await askToShare(`Готово. Проектов: ${count}, ${mb} МБ`)) {
      if (await shareOrDownload(blob, `artist-all-${day}.artist`) !== 'needs-tap') break;
    }
  } catch (e) {
    dlog('backup-all-error', { msg: String(e?.message || e) });
    alert('Не удалось сделать бэкап: ' + (e?.message || e));
  } finally {
    hideExportDialog();
  }
}

// onShown: called once the list is first on screen
export async function showHomeScreen(onShown = null) {
  homeScreenEl.style.display = '';
  appEl.style.display = 'none';
  // pictures left over from earlier saves and deleted projects
  const tg = performance.now();
  collectGarbage()
    .then(n => perf('storage-cleanup', tg, { removed: n }))
    .catch(e => dlog('storage-cleanup-error', { msg: String(e?.message || e) }));

  for (;;) {
    const shown = renderProjectsAndWait(await listProjects());
    onShown?.();
    onShown = null;
    const action = await shown;

    if (action.type === 'delete') {
      if (!confirm(`Удалить проект «${action.project.name || 'Без названия'}»? Это не отменить.`)) continue;
      await deleteProject(action.project.id);
      continue;
    }
    if (action.type === 'copy') {
      try {
        // a new project with the same contents (its pictures shared, not copied)
        await duplicateProject(action.project.id, `${action.project.name || 'Без названия'} (копия)`);
      } catch (e) {
        alert('Не удалось скопировать проект: ' + e.message);
      }
      continue;
    }
    if (action.type === 'backup-all') {
      await backupAll(action.projects);
      continue;
    }
    if (action.type === 'import') {
      try {
        const { importBackupFile } = await import('./ProjectBackup.js');
        showExportProgress('Восстановление…');
        await importBackupFile(action.file, {
          taken: (await listProjects()).map(p => p.name || 'Без названия'),
          save: putProject,
          onProgress: (n, total) => updateExportProgress(n, total, 'Восстановление…'),
        });
      } catch (e) {
        alert('Не удалось импортировать бэкап: ' + e.message);
      } finally {
        hideExportDialog();
      }
      continue;
    }
    if (action.type === 'new') {
      const result = await openNewCanvasDialog();
      if (!result) continue;
      homeScreenEl.style.display = 'none';
      appEl.style.display = '';
      return { mode: 'new', width: result.width, height: result.height };
    }
    let project;
    try {
      const t0 = performance.now();
      project = await getProject(action.project.id);
      perf('open-load', t0);
      if (!project) throw new Error('проекта нет');
    } catch (e) {
      alert('Не удалось открыть проект: ' + e.message);
      continue;
    }
    homeScreenEl.style.display = 'none';
    appEl.style.display = '';
    return { mode: 'open', project };
  }
}
