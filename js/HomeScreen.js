import { listProjects, getProject, deleteProject, putProject, duplicateProject, collectGarbage } from './Storage.js';
import { dlog, perf } from './DebugLog.js';
import { openNewCanvasDialog } from './NewCanvasDialog.js';
import { setIcon } from './Icons.js';

const homeScreenEl = document.getElementById('homeScreen');
const appEl = document.getElementById('app');
const newProjectBtn = document.getElementById('newProjectBtn');
const importProjectBtn = document.getElementById('importProjectBtn');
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
  projectsEmptyEl.style.display = projects.length === 0 ? '' : 'none';

  return new Promise(resolve => {
    function settle(action) {
      newProjectBtn.removeEventListener('click', onNew);
      importProjectBtn.removeEventListener('click', onImportClick);
      importProjectInput.removeEventListener('change', onImportFile);
      resolve(action);
    }
    function onNew() { settle({ type: 'new' }); }
    function onImportClick() { importProjectInput.click(); }
    function onImportFile(e) {
      const file = e.target.files[0];
      e.target.value = '';
      if (file) settle({ type: 'import', file });
    }
    newProjectBtn.addEventListener('click', onNew);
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
    if (action.type === 'import') {
      try {
        const { importProjectBackup } = await import('./ProjectBackup.js');
        const record = await importProjectBackup(action.file);
        await putProject(record);
      } catch (e) {
        alert('Не удалось импортировать бэкап: ' + e.message);
      }
      continue;
    }
    if (action.type === 'new') {
      const result = await openNewCanvasDialog();
      if (!result) continue;
      homeScreenEl.style.display = 'none';
      appEl.style.display = '';
      return { mode: 'new', width: result.width, height: result.height, smooth: result.smooth };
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
