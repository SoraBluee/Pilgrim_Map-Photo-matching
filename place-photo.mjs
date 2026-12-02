import {initialMapView, lightMapStyle} from './site/map-bootstrap.mjs';

const element = id => document.getElementById(id);
const form = element('photo-form');
const fields = form.querySelector('fieldset');
const source = element('source');
const files = element('files');
const selection = element('selection');
const list = element('place-list');
const isShared = document.body.dataset.mode === 'shared';
const maxFiles = 12;
const maxBytes = 20 * 1024 * 1024;

let data;
let selected;
let visible = [];
let map;
let busy = false;
let objectUrls = [];
let shared;

async function request(path, options) {
  const response = await fetch(path, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || '操作未完成。');
  return body;
}

function status(message) {
  element('notice').textContent = message;
}

function textNode(tag, value) {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
}

function photoCard(src, label) {
  const card = document.createElement('li');
  const image = document.createElement('img');
  image.src = src;
  image.alt = '';
  image.loading = 'lazy';
  card.append(image, textNode('span', label));
  return card;
}

function name(place) {
  return place.name || place.id;
}

function count(place) {
  return place.sources.reduce((total, entry) => total + entry.images.length, 0);
}

function normalized(value) {
  return value.normalize('NFKC').toLowerCase();
}

function renderPlaces() {
  if (!data) return;
  const term = normalized(element('search').value.trim());
  const region = element('region').value;
  visible = data.places.filter(place => {
    const labels = [name(place), place.region, ...place.sources.map(entry => entry.label)];
    return (!region || region === place.region) && normalized(labels.join(' ')).includes(term);
  });
  const focused = document.activeElement?.dataset.place;
  element('place-count').textContent = visible.length + ' 处';
  list.replaceChildren(...visible.map(place => {
    const row = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.place = place.id;
    button.setAttribute('aria-pressed', String(place.id === selected?.id));
    button.disabled = busy;
    button.append(textNode('span', name(place)), textNode('small', count(place) + ' 张'));
    row.append(button);
    return row;
  }));
  if (!visible.length) list.append(textNode('li', '没有匹配的地点'));
  if (focused && !busy) [...list.querySelectorAll('button')].find(button => button.dataset.place === focused)?.focus({preventScroll: true});
  updateMap();
}

function focusPlaces() {
  if (!map || !visible.length) return;
  const view = initialMapView(visible.map(place => ({place})));
  if (view.bounds) map.fitBounds(view.bounds, view.fitBoundsOptions);
  else map.jumpTo(view);
}

function updateMap() {
  const points = map?.getSource('places');
  if (!points) return;
  points.setData({
    type: 'FeatureCollection',
    features: visible.map(place => ({
      type: 'Feature',
      geometry: {type: 'Point', coordinates: [place.position.lng, place.position.lat]},
      properties: {id: place.id, selected: place.id === selected?.id, count: count(place)},
    })),
  });
}

async function startMap() {
  try {
    const gl = await import('./site/vendor/maplibre-6.16.0/maplibre-gl.mjs');
    if (!data) return;
    gl.setWorkerUrl(new URL('./site/vendor/maplibre-6.16.0/maplibre-gl-worker.mjs', import.meta.url).href);
    map = new gl.Map({
      container: 'map', style: lightMapStyle(), renderWorldCopies: false,
      maxZoom: 18, attributionControl: false, dragRotate: false,
    });
    map.addControl(new gl.NavigationControl({showCompass: false}));
    map.addControl(new gl.AttributionControl({compact: true}));
    focusPlaces();
    map.on('style.load', () => {
      map.addSource('places', {type: 'geojson', data: {type: 'FeatureCollection', features: []}});
      map.addLayer({
        id: 'places', type: 'circle', source: 'places',
        paint: {
          'circle-radius': ['case', ['get', 'selected'], 9, 5],
          'circle-color': ['case', ['get', 'selected'], '#96372f', ['>', ['get', 'count'], 0], '#427251', '#987566'],
          'circle-stroke-color': '#fff', 'circle-stroke-width': 1.5,
        },
      });
      map.on('click', 'places', event => choose(event.features[0].properties.id, false));
      map.on('mouseenter', 'places', () => map.getCanvas().style.cursor = 'pointer');
      map.on('mouseleave', 'places', () => map.getCanvas().style.cursor = '');
      updateMap();
    });
    map.on('error', () => element('map-status').textContent = '底图暂不可用，可从列表选择地点。');
    map.on('idle', () => {
      if (map.areTilesLoaded()) element('map-status').textContent = '';
    });
  } catch {
    element('map-status').textContent = '地图暂不可用，可从列表选择地点。';
  }
}

function option(label, workId, entryId, referenceType) {
  const node = new Option(label, workId ? JSON.stringify([workId, entryId]) : '');
  node.dataset.referenceType = referenceType || '';
  return node;
}

function renderSources(place, keep) {
  source.replaceChildren(option('选择出处', null, null));
  const existing = document.createElement('optgroup');
  existing.label = '已关联此地点';
  for (const entry of [...place.sources].sort((a, b) => a.images.length - b.images.length)) {
    if (entry.workId !== 'pilgrim') {
      existing.append(option(entry.label + (entry.images.length ? '' : ' · 缺图'), entry.workId, entry.entryId, entry.referenceType));
    }
  }
  if (existing.children.length) source.append(existing);
  const newEntry = document.createElement('optgroup');
  newEntry.label = '关联其他已有出处';
  for (const work of data.works) {
    if (work.id !== 'pilgrim') newEntry.append(option(work.title, work.id, null));
  }
  source.append(newEntry);
  if ([...source.options].some(item => item.value === keep)) source.value = keep;
  else if (existing.children.length === 1) source.value = existing.children[0].value;
  showTimeField();
}

function showTimeField() {
  const chosen = source.selectedOptions[0];
  const workId = chosen?.value ? JSON.parse(chosen.value)[0] : null;
  const kind = data.works.find(work => work.id === workId)?.kind;
  element('time-field').hidden = chosen?.dataset.referenceType === 'page' || !['mv', 'video', 'other'].includes(kind);
  element('time').value = '';
}

function updateSelection() {
  if (shared) return shared.selectFiles([...files.files]);
  for (const url of objectUrls) URL.revokeObjectURL(url);
  objectUrls = [];
  selection.replaceChildren(...[...files.files].slice(0, maxFiles).map(file => {
    const url = URL.createObjectURL(file);
    objectUrls.push(url);
    return photoCard(url, file.name);
  }));
}

function renderExisting(place) {
  const gallery = place.sources.flatMap(({images, label}) => images.map(image => ({image, label})));
  element('existing').hidden = false;
  element('photo-count').textContent = gallery.length + ' 张';
  if (shared) {
    shared.showExisting(gallery);
    return;
  }
  const cards = gallery.map(({image, label}) => photoCard('./site/' + image.src, label));
  element('synced').replaceChildren(...cards);
  if (!cards.length) element('synced').append(textNode('li', '还没有照片'));
}

function choose(id, pan = true, keepSource = '') {
  if (busy) return;
  selected = data.places.find(place => place.id === id);
  if (!selected) return;
  if (shared && !shared.canChangePlace(selected.id)) {
    selected = data.places.find(place => place.id === shared.currentPlace());
    return;
  }
  if (shared && selected.id === shared.currentPlace() && !form.hidden) {
    if (map && pan) map.easeTo({center: [selected.position.lng, selected.position.lat]});
    return;
  }
  form.reset();
  form.hidden = false;
  updateSelection();
  const {lat, lng} = selected.position;
  element('place-title').textContent = name(selected);
  element('place-meta').textContent = [selected.region, lat.toFixed(6) + ', ' + lng.toFixed(6)].filter(Boolean).join(' · ');
  renderSources(selected, keepSource);
  renderExisting(selected);
  renderPlaces();
  if (map && pan) map.easeTo({center: [lng, lat], zoom: shared ? map.getZoom() : Math.max(map.getZoom(), 14)});
  if (shared) shared.choosePlace(selected.id);
  status('');
}

function screenshotTime() {
  if (element('time-field').hidden) return null;
  const value = element('time').value.trim();
  if (!value) return null;
  const match = /^(\d{1,4}):([0-5]?\d)(?:\.(\d{1,3}))?$/.exec(value);
  if (!match) throw new Error('截图时间请写成分:秒，例如 1:24。');
  return (Number(match[1]) * 60 + Number(match[2])) * 1000 + Number((match[3] || '').padEnd(3, '0'));
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy || !selected) return;
  if (shared) {
    try {
      const [workId, entryId] = JSON.parse(source.value);
      await shared.submit({placeId: selected.id, workId, entryId, timecode: screenshotTime(),
        revision: data.revision, permission: element('approved').checked});
    } catch (error) { status(error.message); }
    return;
  }
  const chosenFiles = [...files.files];
  const chosenSource = source.value;
  const placeId = selected.id;
  try {
    if (!chosenFiles.length || chosenFiles.length > maxFiles) throw new Error('每批可选择 1–12 张照片。');
    if (chosenFiles.some(file => file.size > maxBytes)) throw new Error('每张照片需小于或等于 20 MB。');
    const [workId, entryId] = JSON.parse(chosenSource);
    const timecodeMs = screenshotTime();
    busy = true;
    fields.disabled = true;
    renderPlaces();
    const fileIds = [];
    for (const [i, file] of chosenFiles.entries()) {
      status('正在上传 ' + (i + 1) + ' / ' + chosenFiles.length + '…');
      const result = await request('/api/upload', {
        method: 'POST', headers: {'X-Photo-Name': encodeURIComponent(file.name)}, body: file,
      });
      fileIds.push(result.fileId);
    }
    status('正在处理并同步到项目…');
    const synced = await request('/api/sync', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({placeId, workId, entryId, timecodeMs, fileIds, approved: element('approved').checked}),
    });
    const message = '已同步 ' + synced.added + ' 张' + (synced.existing ? '，已有 ' + synced.existing + ' 张' : '') + '。';
    try {
      data = await request('/api/places');
      busy = false;
      choose(placeId, false, chosenSource);
      status(message);
    } catch {
      status(message + '刷新页面可查看最新照片。');
    }
  } catch (error) {
    status(error.message);
  } finally {
    busy = false;
    fields.disabled = false;
    renderPlaces();
  }
});

source.addEventListener('change', () => { showTimeField(); shared?.updateControls(); });
element('approved').addEventListener('change', () => shared?.updateControls());
element('time').addEventListener('input', () => shared?.updateControls());
files.addEventListener('change', updateSelection);
list.addEventListener('click', event => {
  const button = event.target.closest('[data-place]');
  if (button) choose(button.dataset.place);
});
for (const [id, event] of [['search', 'input'], ['region', 'change']]) {
  element(id).addEventListener(event, () => { renderPlaces(); focusPlaces(); });
}

async function loadPlaces(snapshot, preserve = false, focusId) {
  data = snapshot;
  const region = element('region').value;
  const regions = [...new Set(data.places.map(place => place.region).filter(Boolean))];
  element('region').replaceChildren(new Option('全部地区', ''), ...regions.map(region => new Option(region, region)));
  if (regions.includes(region)) element('region').value = region;
  if (preserve && selected && shared) {
    const current = data.places.find(place => place.id === selected.id);
    if (current) renderExisting(current);
    else {
      shared.showExisting([]);
      element('existing').hidden = true;
    }
  }
  if (focusId) {
    element('region').value = '';
    element('search').value = '';
  }
  renderPlaces();
  if (focusId) choose(focusId);
  if (!map && !preserve) {
    element('map-status').textContent = '地点已可选择，正在加载底图…';
    await startMap();
  }
}

function clearPlaces() {
  data = undefined;
  selected = undefined;
  visible = [];
  map?.remove();
  map = undefined;
  form.reset();
  form.hidden = true;
  list.replaceChildren();
  selection.replaceChildren();
  element('existing').hidden = true;
  element('synced').replaceChildren();
  element('place-meta').textContent = '';
  element('place-title').textContent = '先选择地图地点';
  element('place-count').textContent = '';
  status('');
}

try {
  if (isShared) {
    if (window.self !== window.top) {
      element('login').hidden = true;
      throw new Error('请在独立浏览器标签页打开共享工作台。');
    }
    const {startShared} = await import('./workbench-client.mjs?v=8a5314de752a03af');
    shared = startShared({status, loadPlaces, clearPlaces, fields, selection, source, files,
      select: choose, setBusy: value => { busy = value; renderPlaces(); }});
  } else {
    await loadPlaces(await request('/api/places'));
  }
} catch (error) {
  element(isShared ? 'account-status' : 'map-status').textContent = error.message;
}
