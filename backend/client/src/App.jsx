// Drop AI preset library — admin panel v2 (Metronic design language).
// Copyright by Dork Industry.
import { useEffect, useMemo, useState } from 'react';
import { api } from './api.js';
import './metronic.css';

/* ---------------- toast ---------------- */
let toastId = 0;
function useToasts() {
  const [toasts, setToasts] = useState([]);
  const push = (text, kind = '') => {
    const id = ++toastId;
    setToasts((t) => [...t, { id, text, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3800);
  };
  return { toasts, notify: push };
}
function Toasts({ toasts }) {
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>{t.kind === 'success' ? '✓ ' : t.kind === 'error' ? '✕ ' : ''}{t.text}</div>
      ))}
    </div>
  );
}

/* ---------------- login ---------------- */
function Login({ onLogin }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setErr(''); setBusy(true);
    try { await api.login(username.trim(), password); onLogin(); }
    catch (err) { setErr(err.message || 'Invalid login.'); }
    finally { setBusy(false); }
  };
  return (
    <div className="login-wrap">
      <div className="card login-card">
        <div className="login-brand">
          <div className="logo">D</div>
          <div><div className="name">Drop AI</div><div className="tag">Preset Library · Admin</div></div>
        </div>
        <h1>Welcome back</h1>
        <p className="sub">Sign in with your admin account.</p>
        <form onSubmit={submit}>
          {err && <div className="form-error">{err}</div>}
          <div className="field" style={{ marginBottom: 12 }}>
            <span>Login ID</span>
            <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="admin" autoFocus />
          </div>
          <div className="field" style={{ marginBottom: 16 }}>
            <span>Password</span>
            <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="••••••••" />
          </div>
          <button className="btn btn-primary" style={{ width: '100%' }} disabled={busy || !username.trim() || !password}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      </div>
    </div>
  );
}

/* ---------------- shared bits ---------------- */
function Stat({ icon, bg, label, value, hint }) {
  return (
    <div className="card stat">
      <div className="icon-badge" style={{ background: bg }}>{icon}</div>
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {hint && <div className="hint">{hint}</div>}
    </div>
  );
}

function Modal({ title, sub, onClose, children, wide }) {
  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`card modal ${wide ? 'wide' : ''}`}>
        <div className="card-header">
          <div><h2>{title}</h2>{sub && <p>{sub}</p>}</div>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>✕</button>
        </div>
        <div className="card-body">{children}</div>
      </div>
    </div>
  );
}

function catLabel(cats, id) {
  const c = cats.find((x) => x._id === id);
  return c ? c.name : '—';
}

/* ---------------- dashboard ---------------- */
function Dashboard({ notify }) {
  const [ov, setOv] = useState(null);
  const [recent, setRecent] = useState([]);
  useEffect(() => {
    api.overview().then(setOv).catch((e) => notify(e.message, 'error'));
    api.listPresets().then((items) => setRecent(items.slice(0, 5))).catch(() => {});
  }, []);
  if (!ov) return <div className="empty">Loading…</div>;
  return (
    <div>
      <div className="stats">
        <Stat icon="📦" bg="#e0e7ff" label="Total presets" value={ov.presets} hint={`${ov.published} published`} />
        <Stat icon="🗂️" bg="#fef3c7" label="Categories" value={ov.categories} />
        <Stat icon="💻" bg="#dcfce7" label="Devices" value={ov.devices} hint={`${ov.blockedDevices} blocked`} />
        <Stat icon="⬇️" bg="#e0e7ff" label="Downloads" value={ov.downloads} />
        <Stat icon="🚫" bg="#fee2e2" label="Blocked IPs" value={ov.ipBlocks} />
      </div>
      <div className="card">
        <div className="card-header"><div><h2>Recently updated</h2><p>Latest preset activity</p></div></div>
        <div className="card-body flush">
          <div className="table-wrap"><table className="data">
            <thead><tr><th>Name</th><th>Type</th><th>Version</th><th>Downloads</th><th>Status</th></tr></thead>
            <tbody>
              {recent.map((p) => (
                <tr key={p._id}>
                  <td><strong>{p.name}</strong><div className="muted">{p.slug}</div></td>
                  <td><code className="tag">{p.type}</code></td>
                  <td>{p.version}</td>
                  <td>{p.downloadCount}</td>
                  <td>{p.published ? <span className="badge success"><span className="dot" />live</span> : <span className="badge neutral">draft</span>}</td>
                </tr>
              ))}
              {!recent.length && <tr><td colSpan={5}><div className="empty">No presets yet.</div></td></tr>}
            </tbody>
          </table></div>
        </div>
      </div>
    </div>
  );
}

/* ---------------- presets ---------------- */
function PresetForm({ types, cats, initial, onSave, onCancel, notify }) {
  const [f, setF] = useState({
    name: initial?.name || '',
    type: initial?.type || types[0] || 'music',
    categoryId: initial?.category?._id || initial?.category || '',
    description: initial?.description || '',
    tags: (initial?.tags || []).join(', '),
    version: initial?.version || '1.0.0',
    published: initial ? !!initial.published : true,
    previewUrl: initial?.previewUrl || '',
    storage: 'local',
    driveAccount: '',
  });
  const [files, setFiles] = useState([]);
  const [previewFile, setPreviewFile] = useState(null);
  const [storageStatus, setStorageStatus] = useState(null);
  const [driveAccounts, setDriveAccounts] = useState([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.storageStatus().then(setStorageStatus).catch(() => {});
    api.driveAccounts().then(setDriveAccounts).catch(() => {});
  }, []);
  // If the form mounted before the type list loaded, the type may be stuck on
  // the 'music' fallback — sync it once the real list arrives.
  useEffect(() => {
    if (!initial && types.length && !types.includes(f.type)) {
      setF((prev) => ({ ...prev, type: types[0] }));
    }
  }, [types]);
  const set = (k) => (e) => {
    const val = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    if (k === 'categoryId' && val) {
      // Auto-derive type from the selected category name.
      // e.g. "Caption style" -> "caption-style", "Mogrt" -> "mogrt"
      const cat = cats.find((c) => String(c._id) === String(val));
      const catName = cat ? cat.name.toLowerCase() : '';
      let derived = 'effect';
      if (catName.includes('caption')) derived = 'caption-style';
      else if (catName.includes('transition')) derived = 'transition';
      else if (catName.includes('mogrt')) derived = 'mogrt';
      else if (catName.includes('lut')) derived = 'lut';
      else if (catName.includes('music') || catName.includes('audio')) derived = 'music';
      else if (catName.includes('font')) derived = 'font';
      else if (catName.includes('effect')) derived = 'effect';
      else if (catName.includes('thumbnail')) derived = 'thumbnail-pack';
      setF({ ...f, [k]: val, type: derived });
    } else {
      setF({ ...f, [k]: val });
    }
  };
  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const form = new FormData();
      for (const [k, v] of Object.entries(f)) form.append(k, v);
      for (const file of files) form.append('files', file);
      if (previewFile) form.append('previewFile', previewFile);
      await onSave(form, !!initial);
      notify(initial ? 'Preset saved.' : 'Preset created.', 'success');
    } catch (err) {
      notify(err.message, 'error');
    } finally { setBusy(false); }
  };
  const storageLabel = (b) => {
    if (!storageStatus) return b;
    const s = storageStatus[b];
    if (b === 'local') return 'Local storage';
    if (b === 'drive') return `Google Drive ${s?.configured ? '✓' : '(not configured)'}`;
    if (b === 's3') return `S3 ${s?.configured ? `✓ ${s.bucket}` : '(not configured)'}`;
    return b;
  };
  return (
    <form onSubmit={submit}>
      <div className="form-grid">
        <div className="field"><span>Name</span>
          <input className="input" value={f.name} onChange={set('name')} required placeholder="e.g. Liquid Glass Overlays" />
        </div>
        {/* Type hidden — Category is the source of truth. Kept in state for backend compat. */}
        <div className="field"><span>Category</span>
          <select className="select" value={f.categoryId} onChange={set('categoryId')}>
            <option value="">— No category —</option>
            {cats.filter((c) => !c.parent).map((c) => (
              <optgroup key={c._id} label={c.name}>
                <option value={c._id}>{c.name}</option>
                {cats.filter((s) => String(s.parent) === String(c._id)).map((s) => (
                  <option key={s._id} value={s._id}>↳ {s.name}</option>
                ))}
              </optgroup>
            ))}
          </select>
          <span className="hint">Shown under this category in the desktop Library tab.</span>
        </div>
        <div className="field"><span>Version</span>
          <input className="input" value={f.version} onChange={set('version')} />
        </div>
        <div className="field full"><span>Description</span>
          <textarea className="textarea" value={f.description} onChange={set('description')} rows={3} />
        </div>
        <div className="field"><span>Tags (comma separated)</span>
          <input className="input" value={f.tags} onChange={set('tags')} placeholder="upbeat, corporate" />
        </div>
        {!initial && (
          <div className="field"><span>Storage</span>
            <select className="select" value={f.storage} onChange={set('storage')}>
              <option value="local">{storageLabel('local')}</option>
              <option value="drive">{storageLabel('drive')}</option>
              <option value="s3">{storageLabel('s3')}</option>
            </select>
            <span className="hint">Where the asset files are stored. Users download the same way regardless.</span>
          </div>
        )}
        {!initial && f.storage === 'drive' && driveAccounts.length > 1 && (
          <div className="field"><span>Drive account</span>
            <select className="select" value={f.driveAccount ?? ''} onChange={set('driveAccount')}>
              {driveAccounts.map((a) => (
                <option key={a.index} value={a.index}>{a.name}{a.configured ? ' ✓' : ' (incomplete)'}</option>
              ))}
            </select>
            <span className="hint">Which connected Google Drive stores this asset.</span>
          </div>
        )}
        <div className="field"><span>Preview GIF — paste link</span>
          <input className="input" value={f.previewUrl} onChange={set('previewUrl')} placeholder="https://…" />
        </div>
        <div className="field"><span>…or upload GIF directly</span>
          <label className="file-drop">
            {previewFile ? previewFile.name : 'Click to choose a GIF'}
            <input type="file" accept=".gif,image/gif" hidden onChange={(e) => setPreviewFile(e.target.files[0] || null)} />
          </label>
          {previewFile && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPreviewFile(null)}>Remove</button>}
          <span className="hint">Upload wins over the pasted link.</span>
        </div>
        <div className="field full"><span>Preset files {initial && <span className="hint">(add more files to the existing preset)</span>}</span>
            <label className="file-drop">
              {files.length ? `${files.length} file(s) selected` : 'Click to choose files, or drag them here'}
              <input type="file" multiple hidden onChange={(e) => setFiles([...e.target.files])} />
            </label>
            {!!files.length && (
              <div className="file-list">
                {files.map((fl, i) => (
                  <span key={i} className="file-chip">{fl.name}
                    <button type="button" onClick={() => setFiles(files.filter((_, j) => j !== i))}>✕</button>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="field full">
          <label className="check-row"><input type="checkbox" checked={f.published} onChange={set('published')} /> Published (visible in the desktop app)</label>
        </div>
      </div>
      <div className="form-actions" style={{ marginTop: 18 }}>
        <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : initial ? 'Save changes' : 'Create preset'}</button>
        <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}

function Presets({ types, cats, notify }) {
  const [items, setItems] = useState([]);
  const [q, setQ] = useState('');
  const [parentFilter, setParentFilter] = useState('');
  const [childFilter, setChildFilter] = useState('');
  const [page, setPage] = useState(1);
  const PAGE_SIZE = 50;
  const [editing, setEditing] = useState(null);
  const [creating, setCreating] = useState(false);
  const load = () => api.listPresets().then(setItems).catch((e) => notify(e.message, 'error'));
  useEffect(() => { load(); }, []);
  const save = async (form, isEdit) => {
    if (isEdit) {
      // Split files from metadata: metadata goes as JSON, files upload separately.
      const files = form.getAll('files').filter((f) => f instanceof File && f.size > 0);
      const meta = {};
      for (const [k, v] of form.entries()) {
        if (k === 'files' || k === 'previewFile') continue;
        if (!(v instanceof File)) meta[k] = v;
      }
      await api.updatePreset(editing._id, meta);
      if (files.length) {
        const fd = new FormData();
        for (const f of files) fd.append('files', f);
        await api.addFiles(editing._id, fd);
      }
    } else {
      await api.createPreset(form);
    }
    setEditing(null); setCreating(false); load();
  };
  const toggle = async (p) => {
    try { await api.updatePreset(p._id, { published: !p.published }); load(); notify(p.published ? 'Unpublished.' : 'Published.', 'success'); }
    catch (e) { notify(e.message, 'error'); }
  };
  const remove = async (p) => {
    if (!window.confirm(`Permanently delete "${p.name}"? This removes it and its files. This cannot be undone.`)) return;
    try { await api.deletePreset(p._id, true); load(); notify('Preset deleted.', 'success'); }
    catch (e) { notify(e.message, 'error'); }
  };
  const shown = items.filter((p) => {
    if (q && !p.name.toLowerCase().includes(q.toLowerCase()) && !p.slug.includes(q.toLowerCase())) return false;
    if (parentFilter) {
      const cat = p.category;
      const catId = cat?._id || cat;
      const parentCat = cats.find(c => String(c._id) === String(catId));
      const parentId = parentCat?.parent || (parentCat && !parentCat.parent ? parentCat._id : null);
      // Check if preset's category is the parent or a child of the parent
      const isParent = String(catId) === String(parentFilter);
      const isChildOfParent = parentCat && String(parentCat.parent) === String(parentFilter);
      if (!isParent && !isChildOfParent) return false;
    }
    if (childFilter) {
      const cat = p.category;
      const catId = cat?._id || cat;
      if (String(catId) !== String(childFilter)) return false;
    }
    return true;
  });
  const totalPages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const paged = shown.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const parentCats = cats.filter(c => !c.parent);
  const childCats = parentFilter ? cats.filter(c => String(c.parent) === String(parentFilter)) : [];
  return (
    <div>
      <div className="toolbar">
        <div className="search"><span className="sicon">⌕</span><input className="input" placeholder="Search presets…" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} /></div>
        <select className="input" value={parentFilter} onChange={(e) => { setParentFilter(e.target.value); setChildFilter(''); setPage(1); }} style={{ maxWidth: '180px' }}>
          <option value="">All parents</option>
          {parentCats.map(c => <option key={c._id} value={c._id}>{c.name}</option>)}
        </select>
        {parentFilter && (
          <select className="input" value={childFilter} onChange={(e) => { setChildFilter(e.target.value); setPage(1); }} style={{ maxWidth: '180px' }}>
            <option value="">All {parentCats.find(c => String(c._id) === String(parentFilter))?.name}</option>
            {childCats.map(c => <option key={c._id} value={c._id}>{c.name}</option>)}
          </select>
        )}
        <button className="btn btn-primary" onClick={() => setCreating(true)}>+ New preset</button>
      </div>
      <div className="card">
        <div className="card-header"><div><h2>Presets ({shown.length})</h2><p>Click a row's Edit to change details or files · Page {page} of {totalPages}</p></div></div>
        <div className="card-body flush"><div className="table-wrap"><table className="data">
          <thead><tr><th>Name</th><th>Category</th><th>Files</th><th>Downloads</th><th>Status</th><th style={{ textAlign: 'right' }}>Actions</th></tr></thead>
          <tbody>
            {paged.map((p) => (
              <tr key={p._id}>
                <td><strong>{p.name}</strong><div className="muted">{p.slug} · v{p.version}</div></td>
                <td>{p.category ? <span className="badge info">{p.category.name}</span> : <span className="muted">—</span>}</td>
                <td>{p.files.length}
                  {p.files.some((f) => f.meta?.mogrt) && (
                    <div className="muted" style={{ fontSize: '11px', marginTop: '4px' }}>
                      {p.files.filter((f) => f.meta?.mogrt).map((f, i) => (
                        <div key={i}>📦 {f.meta.mogrt.minPremiere}</div>
                      ))}
                    </div>
                  )}
                </td>
                <td>{p.downloadCount}</td>
                <td>{p.published ? <span className="badge success"><span className="dot" />live</span> : <span className="badge neutral">draft</span>}</td>
                <td><div className="row-actions">
                  <button className="btn btn-secondary btn-sm" onClick={() => setEditing(p)}>Edit</button>
                  <button className="btn btn-ghost btn-sm" onClick={() => toggle(p)}>{p.published ? 'Unpublish' : 'Publish'}</button>
                  <button className="btn btn-ghost btn-sm" style={{ color: '#dc2626' }} onClick={() => remove(p)}>Delete</button>
                </div></td>
              </tr>
            ))}
            {!paged.length && <tr><td colSpan={6}><div className="empty"><div className="big">📦</div>No presets found.</div></td></tr>}
          </tbody>
        </table></div></div>
        {totalPages > 1 && (
          <div style={{ display: 'flex', gap: '8px', justifyContent: 'center', marginTop: '16px', alignItems: 'center' }}>
            <button className="btn btn-secondary btn-sm" disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>← Prev</button>
            <span className="muted">Page {page} of {totalPages} ({shown.length} presets)</span>
            <button className="btn btn-secondary btn-sm" disabled={page >= totalPages} onClick={() => setPage(p => Math.min(totalPages, p + 1))}>Next →</button>
          </div>
        )}
      </div>
      {(creating || editing) && (
        <Modal title={editing ? 'Edit preset' : 'New preset'} sub={editing ? editing.slug : 'Fill the details and attach files'} onClose={() => { setCreating(false); setEditing(null); }} wide>
          <PresetForm types={types} cats={cats} initial={editing} onSave={save}
            onCancel={() => { setCreating(false); setEditing(null); }} notify={notify} />
        </Modal>
      )}
    </div>
  );
}

/* ---------------- categories ---------------- */
function CategoryForm({ cats, initial, onDone, notify }) {
  const [name, setName] = useState(initial?.name || '');
  const [parent, setParent] = useState(initial?.parent || '');
  const [order, setOrder] = useState(initial?.order || 0);
  const [enabled, setEnabled] = useState(initial ? !!initial.enabled : true);
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const body = { name: name.trim(), parent: parent || null, order: Number(order) || 0, enabled };
      if (initial) await api.updateCategory(initial._id, body);
      else await api.createCategory(body);
      notify(initial ? 'Category saved.' : 'Category created.', 'success');
      onDone();
    } catch (err) { notify(err.message, 'error'); }
    finally { setBusy(false); }
  };
  const parents = cats.filter((c) => !c.parent && (!initial || String(c._id) !== String(initial._id)));
  return (
    <form onSubmit={submit}>
      <div className="form-grid">
        <div className="field"><span>Name</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} required placeholder="e.g. Transitions" />
        </div>
        <div className="field"><span>Parent (empty = top-level category)</span>
          <select className="select" value={parent} onChange={(e) => setParent(e.target.value)}>
            <option value="">— Top level —</option>
            {parents.map((c) => <option key={c._id} value={c._id}>{c.name}</option>)}
          </select>
        </div>
        <div className="field"><span>Order</span>
          <input className="input" type="number" value={order} onChange={(e) => setOrder(e.target.value)} />
        </div>
        <div className="field"><span>&nbsp;</span>
          <label className="check-row"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Enabled (shown in the app)</label>
        </div>
      </div>
      <div className="form-actions" style={{ marginTop: 18 }}>
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : initial ? 'Save' : 'Create'}</button>
        <button type="button" className="btn btn-ghost" onClick={onDone} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}

function Categories({ notify, onChanged }) {
  const [cats, setCats] = useState([]);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(null);
  const load = () => api.listCategories().then((c) => { setCats(c); onChanged && onChanged(c); }).catch((e) => notify(e.message, 'error'));
  useEffect(() => { load(); }, []);
  const remove = async (c) => {
    if (!window.confirm(`Delete category "${c.name}"? Its subcategories become top-level; presets keep working.`)) return;
    try { await api.deleteCategory(c._id); load(); notify('Category deleted.', 'success'); }
    catch (e) { notify(e.message, 'error'); }
  };
  const tops = cats.filter((c) => !c.parent);
  const subsOf = (id) => cats.filter((c) => String(c.parent) === String(id));
  const row = (c, depth) => (
    <tr key={c._id}>
      <td>
        {depth > 0 && <span className="tree-indent">↳</span>}
        <strong>{c.name}</strong>
        <div className="muted">{c.slug}</div>
      </td>
      <td><code className="tag">{c.slug}</code></td>
      <td>{c.order}</td>
      <td>{c.enabled ? <span className="badge success"><span className="dot" />on</span> : <span className="badge neutral">off</span>}</td>
      <td><div className="row-actions">
        <button className="btn btn-secondary btn-sm" onClick={() => setEditing(c)}>Edit</button>
        <button className="btn btn-ghost btn-sm" style={{ color: '#dc2626' }} onClick={() => remove(c)}>Delete</button>
      </div></td>
    </tr>
  );
  return (
    <div>
      <div className="toolbar">
        <div><h2 style={{ margin: 0, fontSize: 16 }}>Categories</h2><p className="muted" style={{ margin: '2px 0 0', fontSize: 12.5 }}>These become the filter chips in the desktop app's Library tab. Nest subcategories under a parent.</p></div>
        <button className="btn btn-primary" onClick={() => setCreating(true)}>+ New category</button>
      </div>
      <div className="card"><div className="card-body flush"><div className="table-wrap"><table className="data">
        <thead><tr><th>Name</th><th>Key</th><th>Order</th><th>Status</th><th style={{ textAlign: 'right' }}>Actions</th></tr></thead>
        <tbody>
          {tops.map((c) => [row(c, 0), ...subsOf(c._id).map((s) => row(s, 1))]).flat()}
          {!cats.length && <tr><td colSpan={5}><div className="empty"><div className="big">🗂️</div>No categories yet — create one to organize your presets.</div></td></tr>}
        </tbody>
      </table></div></div></div>
      {(creating || editing) && (
        <Modal title={editing ? 'Edit category' : 'New category'} onClose={() => { setCreating(false); setEditing(null); }}>
          <CategoryForm cats={cats} initial={editing} notify={notify}
            onDone={() => { setCreating(false); setEditing(null); load(); }} />
        </Modal>
      )}
    </div>
  );
}

/* ---------------- devices ---------------- */
function Devices({ notify }) {
  const [items, setItems] = useState([]);
  const [q, setQ] = useState('');
  const load = () => api.listDevices().then(setItems).catch((e) => notify(e.message, 'error'));
  useEffect(() => { load(); }, []);
  const setBlocked = async (d, blocked) => {
    const reason = blocked ? window.prompt(`Block this device (${d.deviceId})? Reason (optional):`, '') : null;
    if (blocked && reason === null) return;
    try {
      await api.updateDevice(d._id, blocked ? { blocked: true, blockReason: reason || '' } : { blocked: false });
      load(); notify(blocked ? 'Device blocked.' : 'Device unblocked.', 'success');
    } catch (e) { notify(e.message, 'error'); }
  };
  const shown = items.filter((d) => !q || d.deviceId.toLowerCase().includes(q.toLowerCase()) || (d.lastIp || '').includes(q) || (d.label || '').toLowerCase().includes(q.toLowerCase()));
  const timeAgo = (t) => {
    if (!t) return '—';
    const s = Math.floor((Date.now() - new Date(t).getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    return `${Math.floor(s / 86400)}d ago`;
  };
  return (
    <div>
      <div className="toolbar">
        <div><h2 style={{ margin: 0, fontSize: 16 }}>Devices ({shown.length})</h2><p className="muted" style={{ margin: '2px 0 0', fontSize: 12.5 }}>Every desktop app that checked in. Block one and its app closes with “Your IP got blocked — contact support.”</p></div>
        <div className="search"><span className="sicon">⌕</span><input className="input" placeholder="Search device / IP…" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      </div>
      <div className="card"><div className="card-body flush"><div className="table-wrap"><table className="data">
        <thead><tr><th>Device</th><th>MAC</th><th>Last IP</th><th>App</th><th>Last seen</th><th>Status</th><th style={{ textAlign: 'right' }}>Actions</th></tr></thead>
        <tbody>
          {shown.map((d) => (
            <tr key={d._id}>
              <td><strong>{d.label || d.deviceId.slice(0, 12) + '…'}</strong><div className="muted">{d.deviceId}</div></td>
              <td><code className="tag">{(d.macs && d.macs[0] ? d.macs[0].slice(0, 12) + '…' : '—')}</code></td>
              <td><code className="tag">{d.lastIp || '—'}</code></td>
              <td className="muted">{d.appVersion || '—'} · {d.platform || '—'}</td>
              <td className="muted">{timeAgo(d.lastSeen)}</td>
              <td>{d.blocked ? <span className="badge danger"><span className="dot" />blocked</span> : <span className="badge success"><span className="dot" />active</span>}</td>
              <td><div className="row-actions">
                {d.blocked
                  ? <button className="btn btn-secondary btn-sm" onClick={() => setBlocked(d, false)}>Unblock</button>
                  : <button className="btn btn-ghost btn-sm" style={{ color: '#dc2626' }} onClick={() => setBlocked(d, true)}>Block</button>}
              </div></td>
            </tr>
          ))}
          {!shown.length && <tr><td colSpan={7}><div className="empty"><div className="big">💻</div>No devices yet — they appear when the desktop app launches.</div></td></tr>}
        </tbody>
      </table></div></div></div>
    </div>
  );
}

/* ---------------- IP blocks ---------------- */
function IpBlocks({ notify }) {
  const [items, setItems] = useState([]);
  const [ip, setIp] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => api.listIpBlocks().then(setItems).catch((e) => notify(e.message, 'error'));
  useEffect(() => { load(); }, []);
  const add = async (e) => {
    e.preventDefault();
    if (busy || !ip.trim()) return;
    setBusy(true);
    try { await api.createIpBlock({ ip: ip.trim(), reason: reason.trim() }); setIp(''); setReason(''); load(); notify('IP blocked.', 'success'); }
    catch (err) { notify(err.message, 'error'); }
    finally { setBusy(false); }
  };
  const remove = async (b) => {
    if (!window.confirm(`Unblock ${b.ip}?`)) return;
    try { await api.deleteIpBlock(b._id); load(); notify('IP unblocked.', 'success'); }
    catch (e) { notify(e.message, 'error'); }
  };
  return (
    <div>
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-header"><div><h2>Block an IP</h2><p>Blocked IPs get “Your IP got blocked — contact support” and their app closes</p></div></div>
        <div className="card-body">
          <form onSubmit={add} style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <input className="input" style={{ maxWidth: 200 }} placeholder="e.g. 1.2.3.4" value={ip} onChange={(e) => setIp(e.target.value)} required />
            <input className="input" style={{ flex: 1, minWidth: 200 }} placeholder="Reason (optional)" value={reason} onChange={(e) => setReason(e.target.value)} />
            <button className="btn btn-danger" disabled={busy}>{busy ? 'Blocking…' : 'Block IP'}</button>
          </form>
        </div>
      </div>
      <div className="card">
        <div className="card-header"><div><h2>Blocked IPs ({items.length})</h2></div></div>
        <div className="card-body flush"><div className="table-wrap"><table className="data">
          <thead><tr><th>IP</th><th>Reason</th><th>Blocked on</th><th style={{ textAlign: 'right' }}>Actions</th></tr></thead>
          <tbody>
            {items.map((b) => (
              <tr key={b._id}>
                <td><code className="tag">{b.ip}</code></td>
                <td className="muted">{b.reason || '—'}</td>
                <td className="muted">{new Date(b.createdAt).toLocaleString()}</td>
                <td><div className="row-actions"><button className="btn btn-secondary btn-sm" onClick={() => remove(b)}>Unblock</button></div></td>
              </tr>
            ))}
            {!items.length && <tr><td colSpan={4}><div className="empty"><div className="big">🚫</div>No blocked IPs.</div></td></tr>}
          </tbody>
        </table></div></div>
      </div>
    </div>
  );
}

/* ---------------- users ---------------- */
function UserForm({ user, onDone, notify }) {
  const [plan, setPlan] = useState(user.plan);
  const [planStatus, setPlanStatus] = useState(user.planStatus);
  const [trialEndsAt, setTrialEndsAt] = useState(user.trialEndsAt ? new Date(user.trialEndsAt).toISOString().slice(0, 16) : '');
  const [subscriptionEndsAt, setSubscriptionEndsAt] = useState(user.subscriptionEndsAt ? new Date(user.subscriptionEndsAt).toISOString().slice(0, 16) : '');
  const [blocked, setBlocked] = useState(!!user.blocked);
  const [blockReason, setBlockReason] = useState(user.blockReason || '');
  const [notes, setNotes] = useState(user.notes || '');
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      await api.updateUser(user._id, {
        plan, planStatus,
        trialEndsAt: trialEndsAt ? new Date(trialEndsAt).toISOString() : null,
        subscriptionEndsAt: subscriptionEndsAt ? new Date(subscriptionEndsAt).toISOString() : null,
        blocked, blockReason, notes,
      });
      notify('User updated — applies to their app immediately.', 'success');
      onDone();
    } catch (err) { notify(err.message, 'error'); }
    finally { setBusy(false); }
  };
  const grantTrial = async (days) => {
    if (busy) return;
    setBusy(true);
    try {
      await api.updateUser(user._id, {
        plan: 'trial', planStatus: 'active', blocked: false,
        trialEndsAt: new Date(Date.now() + days * 864e5).toISOString(),
      });
      notify(`Free trial granted (${days} days).`, 'success');
      onDone();
    } catch (err) { notify(err.message, 'error'); }
    finally { setBusy(false); }
  };
  return (
    <form onSubmit={submit}>
      <div className="form-grid">
        <div className="field"><span>Plan</span>
          <select className="select" value={plan} onChange={(e) => setPlan(e.target.value)}>
            <option value="trial">Free trial</option>
            <option value="basic">Basic</option>
            <option value="pro">Pro</option>
          </select>
        </div>
        <div className="field"><span>Plan status</span>
          <select className="select" value={planStatus} onChange={(e) => setPlanStatus(e.target.value)}>
            <option value="active">Active</option>
            <option value="expired">Expired</option>
            <option value="cancelled">Cancelled</option>
          </select>
        </div>
        <div className="field"><span>Trial ends</span>
          <input className="input" type="datetime-local" value={trialEndsAt} onChange={(e) => setTrialEndsAt(e.target.value)} />
        </div>
        <div className="field"><span>Subscription ends</span>
          <input className="input" type="datetime-local" value={subscriptionEndsAt} onChange={(e) => setSubscriptionEndsAt(e.target.value)} />
        </div>
        <div className="field full"><span>Quick actions</span>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => grantTrial(7)}>Grant 7-day trial</button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => grantTrial(14)}>Grant 14-day trial</button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => grantTrial(30)}>Grant 30-day trial</button>
          </div>
        </div>
        <div className="field full">
          <label className="check-row"><input type="checkbox" checked={blocked} onChange={(e) => setBlocked(e.target.checked)} /> Blocked (app shows "account blocked — contact support")</label>
        </div>
        {blocked && (
          <div className="field full"><span>Block reason</span>
            <input className="input" value={blockReason} onChange={(e) => setBlockReason(e.target.value)} placeholder="Reason (optional)" />
          </div>
        )}
        <div className="field full"><span>Notes (private)</span>
          <textarea className="textarea" value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} />
        </div>
      </div>
      <div className="form-actions" style={{ marginTop: 18 }}>
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
        <button type="button" className="btn btn-ghost" onClick={onDone} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}

function Users({ notify }) {
  const [items, setItems] = useState([]);
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState(null);
  const load = () => api.listUsers(q).then(setItems).catch((e) => notify(e.message, 'error'));
  useEffect(() => { load(); }, []);
  const search = (e) => { e.preventDefault(); load(); };
  const planBadge = (p) => p === 'pro' ? 'info' : p === 'basic' ? 'success' : 'warning';
  return (
    <div>
      <div className="toolbar">
        <form onSubmit={search} className="search"><span className="sicon">⌕</span>
          <input className="input" placeholder="Search email / name…" value={q} onChange={(e) => setQ(e.target.value)} />
        </form>
        <span className="muted">{items.length} users</span>
      </div>
      <div className="card"><div className="card-body flush"><div className="table-wrap"><table className="data">
        <thead><tr><th>User</th><th>Plan</th><th>Status</th><th>Trial / sub ends</th><th>Last login</th><th style={{ textAlign: 'right' }}>Actions</th></tr></thead>
        <tbody>
          {items.map((u) => (
            <tr key={u._id}>
              <td><strong>{u.name || u.email}</strong><div className="muted">{u.email}{u.phone ? ` · ${u.phone}` : ''}</div></td>
              <td><span className={`badge ${planBadge(u.plan)}`}>{u.plan}</span></td>
              <td>{u.blocked ? <span className="badge danger"><span className="dot" />blocked</span>
                : u.accessActive ? <span className="badge success"><span className="dot" />active</span>
                : <span className="badge neutral">expired</span>}</td>
              <td className="muted">{u.plan === 'trial'
                ? (u.trialEndsAt ? new Date(u.trialEndsAt).toLocaleDateString() : '—')
                : (u.subscriptionEndsAt ? new Date(u.subscriptionEndsAt).toLocaleDateString() : '—')}</td>
              <td className="muted">{u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleDateString() : 'never'}</td>
              <td><div className="row-actions">
                <button className="btn btn-secondary btn-sm" onClick={() => setEditing(u)}>Manage</button>
              </div></td>
            </tr>
          ))}
          {!items.length && <tr><td colSpan={6}><div className="empty"><div className="big">👥</div>No users yet — they appear when someone logs in.</div></td></tr>}
        </tbody>
      </table></div></div></div>
      {editing && (
        <Modal title={`Manage ${editing.email}`} sub="Plan changes apply to their app immediately" onClose={() => setEditing(null)}>
          <UserForm user={editing} notify={notify} onDone={() => { setEditing(null); load(); }} />
        </Modal>
      )}
    </div>
  );
}

/* ---------------- plans + orders + settings ---------------- */
/* ---------------- chat access review ---------------- */
function ChatAccess({ notify }) {
  const [items, setItems] = useState([]);
  const [busy, setBusy] = useState('');
  const load = () => api.listChatAccess().then(setItems).catch((e) => notify(e.message, 'error'));
  useEffect(() => { load(); }, []);
  const review = async (u, action) => {
    if (action === 'reject' && !confirm(`Reject chat access for ${u.email}? They will need to purchase again.`)) return;
    setBusy(u._id + action);
    try {
      const r = await api.reviewChatAccess(u._id, action);
      load();
      notify(action === 'approve' ? `Chat approved for ${u.email} — ${Number(r.tokensLimit || 0).toLocaleString()} tokens granted.` : `Chat access rejected for ${u.email}.`, 'success');
    } catch (e) { notify(e.message, 'error'); }
    finally { setBusy(''); }
  };
  return (
    <div>
      <div className="toolbar">
        <div><h2 style={{ margin: 0, fontSize: 16 }}>Chat access ({items.length} pending)</h2><p className="muted" style={{ margin: '2px 0 0', fontSize: 12.5 }}>Users who paid and are waiting for review. Approve to unlock the AI chatbox with the plan's token allowance.</p></div>
      </div>
      <div className="card"><div className="card-body flush"><div className="table-wrap"><table className="data">
        <thead><tr><th>User</th><th>Plan</th><th>Requested</th><th style={{ textAlign: 'right' }}>Actions</th></tr></thead>
        <tbody>
          {items.map((u) => (
            <tr key={u._id}>
              <td><strong>{u.email}</strong>{u.name ? <div className="muted">{u.name}</div> : null}</td>
              <td><code className="tag">{u.plan || '—'}</code> <span className="muted">{u.planStatus || ''}</span></td>
              <td className="muted">{u.createdAt ? new Date(u.createdAt).toLocaleString() : '—'}</td>
              <td><div className="row-actions" style={{ justifyContent: 'flex-end' }}>
                <button className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => review(u, 'approve')}>{busy === u._id + 'approve' ? 'Approving…' : 'Approve'}</button>
                <button className="btn btn-ghost btn-sm" style={{ color: '#dc2626' }} disabled={!!busy} onClick={() => review(u, 'reject')}>{busy === u._id + 'reject' ? 'Rejecting…' : 'Reject'}</button>
              </div></td>
            </tr>
          ))}
          {!items.length && <tr><td colSpan={4}><div className="empty"><div className="big">✅</div>No pending requests — the queue is clear.</div></td></tr>}
        </tbody>
      </table></div></div></div>
    </div>
  );
}

function Plans({ notify }) {
  const [plans, setPlans] = useState([]);
  const [orders, setOrders] = useState([]);
  const [editing, setEditing] = useState(null);
  const [creating, setCreating] = useState(false);
  const [f, setF] = useState({});
  const [busy, setBusy] = useState(false);
  const load = () => {
    api.listPlans().then(setPlans).catch((e) => notify(e.message, 'error'));
    api.listOrders().then(setOrders).catch(() => {});
  };
  useEffect(() => { load(); }, []);
  const startEdit = (p) => { setCreating(false); setEditing(p); setF({ name: p.name, description: p.description, pricePaise: p.pricePaise, interval: p.interval, trialDays: p.trialDays, tokensIncluded: p.tokensIncluded || 0, features: (p.features || []).join(', '), active: p.active }); };
  const startCreate = () => { setEditing(null); setCreating(true); setF({ name: '', slug: '', description: '', pricePaise: '', interval: 'monthly', trialDays: 0, tokensIncluded: 0, features: 'mcp', active: true }); };
  const save = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      if (creating) {
        await api.createPlan({ ...f, slug: f.slug, priceRupees: Number(f.pricePaise) || 0 });
        notify('Plan created.', 'success');
      } else {
        await api.updatePlan(editing._id, { ...f, pricePaise: Math.round(Number(f.pricePaise) * 100) });
        notify('Plan updated.', 'success');
      }
      setEditing(null); setCreating(false); load();
    } catch (err) { notify(err.message, 'error'); }
    finally { setBusy(false); }
  };
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const formOpen = editing || creating;
  return (
    <div>
      <div className="toolbar">
        <span className="muted">{plans.length} plans</span>
        <span style={{ flex: 1 }} />
        <button className="btn btn-primary btn-sm" onClick={startCreate}>+ New plan</button>
      </div>
      <div className="stats">
        {plans.map((p) => (
          <div className="card stat" key={p._id}>
            <div className="label">{p.name}</div>
            <div className="value">₹{(p.pricePaise / 100).toFixed(p.pricePaise % 100 ? 2 : 0)}</div>
            <div className="hint">{p.interval}{p.trialDays ? ` · ${p.trialDays}-day trial` : ''}</div>
            <div className="hint">{(p.features || []).join(' · ')}</div>
            <div className="hint">💬 {Number(p.tokensIncluded || 0).toLocaleString()} chat tokens on approval</div>
            <div style={{ marginTop: 10 }}>
              {!p.active && <span className="badge neutral">inactive</span>}{' '}
              <button className="btn btn-secondary btn-sm" onClick={() => startEdit(p)}>Edit</button>
            </div>
          </div>
        ))}
      </div>
      <div className="card">
        <div className="card-header"><div><h2>Recent payments ({orders.length})</h2><p>Razorpay orders</p></div></div>
        <div className="card-body flush"><div className="table-wrap"><table className="data">
          <thead><tr><th>When</th><th>User</th><th>Plan</th><th>Amount</th><th>Status</th></tr></thead>
          <tbody>
            {orders.map((o) => (
              <tr key={o._id}>
                <td className="muted">{new Date(o.createdAt).toLocaleString()}</td>
                <td>{o.user?.email || '—'}</td>
                <td><code className="tag">{o.plan}</code></td>
                <td>₹{(o.amountPaise / 100).toFixed(2)}</td>
                <td>{o.status === 'paid' ? <span className="badge success"><span className="dot" />paid</span>
                  : o.status === 'failed' ? <span className="badge danger">failed</span>
                  : <span className="badge warning">pending</span>}</td>
              </tr>
            ))}
            {!orders.length && <tr><td colSpan={5}><div className="empty">No payments yet.</div></td></tr>}
          </tbody>
        </table></div></div>
      </div>
      {formOpen && (
        <Modal title={creating ? 'New plan' : `Edit ${editing.slug}`} onClose={() => { setEditing(null); setCreating(false); }}>
          <form onSubmit={save}>
            <div className="form-grid">
              <div className="field"><span>Name</span><input className="input" value={f.name} onChange={set('name')} required /></div>
              {creating && <div className="field"><span>Slug (lowercase, no spaces)</span><input className="input" value={f.slug} onChange={set('slug')} required placeholder="e.g. team" /></div>}
              <div className="field"><span>Price (₹)</span><input className="input" type="number" min="0" step="0.01" value={f.pricePaise} onChange={set('pricePaise')} required /></div>
              <div className="field"><span>Billing interval</span>
                <select className="select" value={f.interval} onChange={set('interval')}>
                  <option value="monthly">Monthly</option><option value="yearly">Yearly</option><option value="one-time">One-time</option>
                </select></div>
              <div className="field"><span>Trial days</span><input className="input" type="number" min="0" value={f.trialDays} onChange={set('trialDays')} /></div>
              <div className="field"><span>Chat tokens included (granted on approval)</span><input className="input" type="number" min="0" step="1" value={f.tokensIncluded} onChange={set('tokensIncluded')} placeholder="e.g. 100000" /><span className="hint">0 = no chat tokens from this plan</span></div>
              <div className="field full"><span>Description</span><input className="input" value={f.description} onChange={set('description')} /></div>
              <div className="field full"><span>Features (comma separated: mcp, chatbox)</span><input className="input" value={f.features} onChange={set('features')} /></div>
              <div className="field full"><label className="check-row"><input type="checkbox" checked={f.active} onChange={set('active')} /> Active (shown to users)</label></div>
            </div>
            <div className="form-actions" style={{ marginTop: 18 }}>
              <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : creating ? 'Create plan' : 'Save'}</button>
              <button type="button" className="btn btn-ghost" onClick={() => { setEditing(null); setCreating(false); }} disabled={busy}>Cancel</button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}

function Settings({ notify }) {
  const [gateway, setGateway] = useState('razorpay');
  const [keys, setKeys] = useState({ keyIdSet: false, keySecretSet: false, keyIdTail: '' });
  const [keyId, setKeyId] = useState('');
  const [keySecret, setKeySecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [keyBusy, setKeyBusy] = useState(false);
  const [smtp, setSmtp] = useState(null);
  const [smtpForm, setSmtpForm] = useState({ host: 'smtp.gmail.com', port: 587, secure: false, user: '', pass: '', from: '' });
  const [smtpBusy, setSmtpBusy] = useState(false);
  const [freeForAll, setFreeForAll] = useState(false);
  const [freeBusy, setFreeBusy] = useState(false);
  const applySmtp = (s) => {
    if (!s) return;
    setSmtp(s);
    setSmtpForm({ host: s.host || 'smtp.gmail.com', port: s.port || 587, secure: !!s.secure, user: s.user || '', pass: '', from: s.from || '' });
  };
  useEffect(() => {
    api.getSettings().then((s) => { setGateway(s.gateway); if (s.keys) setKeys(s.keys); applySmtp(s.smtp); setFreeForAll(!!s.freeAccessForAll); }).catch((e) => notify(e.message, 'error'));
  }, []);
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    try { await api.updateSetting('paymentGateway', gateway); notify('Payment gateway switched.', 'success'); }
    catch (err) { notify(err.message, 'error'); }
    finally { setBusy(false); }
  };
  const saveKeys = async (e) => {
    e.preventDefault();
    if (keyBusy) return;
    setKeyBusy(true);
    try {
      if (keyId.trim()) await api.updateSetting('razorpayKeyId', keyId.trim());
      if (keySecret.trim()) await api.updateSetting('razorpayKeySecret', keySecret.trim());
      const s = await api.getSettings();
      if (s.keys) setKeys(s.keys);
      setKeyId(''); setKeySecret('');
      notify('Razorpay keys updated — used immediately.', 'success');
    } catch (err) { notify(err.message, 'error'); }
    finally { setKeyBusy(false); }
  };
  const smtpSet = (k) => (e) => setSmtpForm({ ...smtpForm, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const saveSmtp = async (e) => {
    e.preventDefault();
    if (smtpBusy) return;
    setSmtpBusy(true);
    try {
      const r = await api.saveSmtp({ ...smtpForm, port: Number(smtpForm.port) || 587 });
      applySmtp(r.smtp);
      notify('SMTP verified and saved — login codes will use it immediately.', 'success');
    } catch (err) { notify(err.message, 'error'); }
    finally { setSmtpBusy(false); }
  };
  const testSmtp = async () => {
    if (smtpBusy) return;
    setSmtpBusy(true);
    try {
      const r = await api.testSmtp();
      applySmtp(r.smtp);
      notify('SMTP login verified.', 'success');
    } catch (err) { notify(err.message, 'error'); }
    finally { setSmtpBusy(false); }
  };
  const toggleFreeForAll = async (e) => {
    const next = e.target.checked;
    if (freeBusy) return;
    setFreeBusy(true);
    try {
      await api.updateSetting('freeAccessForAll', next);
      setFreeForAll(next);
      notify(next ? 'All accounts are free now — paywall and checkout are off.' : 'Free-for-all is off — saved plans/trials apply again.', 'success');
    } catch (err) { notify(err.message, 'error'); }
    finally { setFreeBusy(false); }
  };
  return (
    <div style={{ display: 'grid', gap: 20, maxWidth: 640 }}>
      <div className="card">
        <div className="card-header"><div><h2>Account access</h2><p>Keep every existing and new account free for now</p></div></div>
        <div className="card-body">
          <label className="check-row">
            <input type="checkbox" checked={freeForAll} onChange={toggleFreeForAll} disabled={freeBusy} />
            Free access for all accounts
          </label>
          <p className="muted" style={{ marginTop: 10 }}>
            {freeForAll
              ? 'ON — trial expiry, subscription expiry and checkout are bypassed. Blocked accounts stay blocked; chat approval/token limits still apply.'
              : 'OFF — each account follows its saved trial or subscription. Turning this on preserves those dates for later.'}
          </p>
        </div>
      </div>
      <div className="card">
        <div className="card-header"><div><h2>Payments</h2><p>Switch the active gateway any time — applies immediately</p></div></div>
        <div className="card-body">
          <form onSubmit={save}>
            <div className="field" style={{ marginBottom: 16 }}><span>Active payment gateway</span>
              <select className="select" value={gateway} onChange={(e) => setGateway(e.target.value)}>
                <option value="razorpay">Razorpay</option>
                <option value="stripe">Stripe (coming soon)</option>
              </select>
            </div>
            <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
          </form>
        </div>
      </div>
      <div className="card">
        <div className="card-header"><div><h2>Razorpay API keys</h2><p>Panel keys override the server .env — change them any time</p></div></div>
        <div className="card-body">
          <p className="muted" style={{ marginBottom: 16 }}>
            Status: {keys.keyIdSet ? <span className="badge success">Key ID set{keys.keyIdTail}</span> : <span className="badge warning">Key ID missing</span>}{' '}
            {keys.keySecretSet ? <span className="badge success">Secret set</span> : <span className="badge warning">Secret missing</span>}
          </p>
          <form onSubmit={saveKeys}>
            <div className="field" style={{ marginBottom: 12 }}><span>Key ID (rzp_live_…)</span>
              <input className="input" value={keyId} onChange={(e) => setKeyId(e.target.value)} placeholder="Leave blank to keep current" autoComplete="off" />
            </div>
            <div className="field" style={{ marginBottom: 16 }}><span>Key Secret</span>
              <input className="input" type="password" value={keySecret} onChange={(e) => setKeySecret(e.target.value)} placeholder="Leave blank to keep current" autoComplete="new-password" />
            </div>
            <button className="btn btn-primary" disabled={keyBusy}>{keyBusy ? 'Saving…' : 'Save keys'}</button>
          </form>
        </div>
      </div>
      <div className="card">
        <div className="card-header"><div><h2>Email login codes (SMTP)</h2><p>Verified before saving — applies immediately, no redeploy</p></div></div>
        <div className="card-body">
          <p className="muted" style={{ marginBottom: 16 }}>
            Status: {smtp?.configured ? <span className="badge success">Configured ({smtp.source})</span> : <span className="badge warning">Not configured</span>}{' '}
            {smtp?.passSet ? <span className="badge success">Password set</span> : <span className="badge warning">Password missing</span>}
          </p>
          <form onSubmit={saveSmtp}>
            <div className="form-grid">
              <div className="field"><span>SMTP host</span><input className="input" value={smtpForm.host} onChange={smtpSet('host')} autoComplete="off" /></div>
              <div className="field"><span>Port</span><input className="input" type="number" value={smtpForm.port} onChange={smtpSet('port')} /></div>
              <div className="field"><span>Email username</span><input className="input" value={smtpForm.user} onChange={smtpSet('user')} autoComplete="off" /></div>
              <div className="field"><span>From email</span><input className="input" value={smtpForm.from} onChange={smtpSet('from')} autoComplete="off" /></div>
              <div className="field full"><span>Gmail App Password / SMTP password</span>
                <input className="input" type="password" value={smtpForm.pass} onChange={smtpSet('pass')} placeholder="Paste new App Password — blank keeps current" autoComplete="new-password" />
                <span className="hint">For Gmail, use a Google App Password, not the normal account password. Spaces are removed automatically.</span>
              </div>
              <div className="field full"><label className="check-row"><input type="checkbox" checked={smtpForm.secure} onChange={smtpSet('secure')} /> Secure connection (usually ON only for port 465)</label></div>
            </div>
            <div style={{ display: 'flex', gap: 10, marginTop: 16, flexWrap: 'wrap' }}>
              <button className="btn btn-primary" disabled={smtpBusy}>{smtpBusy ? 'Verifying…' : 'Verify & save SMTP'}</button>
              <button className="btn btn-ghost" type="button" onClick={testSmtp} disabled={smtpBusy}>Test current login</button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}

/* ---------------- storage settings ---------------- */
function StorageSettings({ notify }) {
  const [status, setStatus] = useState(null);
  const [cache, setCache] = useState(null);
  const [maxMb, setMaxMb] = useState('');
  const [s3, setS3] = useState({ bucket: '', region: '', accessKeyId: '', secretAccessKey: '', endpoint: '' });
  const [accounts, setAccounts] = useState([]);
  const [busy, setBusy] = useState(false);
  const load = () => {
    api.storageStatus().then(setStatus).catch((e) => notify(e.message, 'error'));
    api.driveAccounts().then(setAccounts).catch(() => {});
    api.cacheStats().then((c) => { setCache(c); setMaxMb(String(c.maxMb)); }).catch(() => {});
  };
  useEffect(() => { load(); }, []);
  const saveS3 = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      if (s3.bucket.trim()) await api.updateSetting('s3Bucket', s3.bucket.trim());
      if (s3.region.trim()) await api.updateSetting('s3Region', s3.region.trim());
      if (s3.accessKeyId.trim()) await api.updateSetting('s3AccessKeyId', s3.accessKeyId.trim());
      if (s3.secretAccessKey.trim()) await api.updateSetting('s3SecretAccessKey', s3.secretAccessKey.trim());
      if (s3.endpoint.trim()) await api.updateSetting('s3Endpoint', s3.endpoint.trim());
      setS3({ bucket: '', region: '', accessKeyId: '', secretAccessKey: '', endpoint: '' });
      load();
      notify('S3 settings saved.', 'success');
    } catch (err) { notify(err.message, 'error'); }
    finally { setBusy(false); }
  };
  const s3Set = (k) => (e) => setS3({ ...s3, [k]: e.target.value });
  const acctSet = (i, k) => (e) => {
    const next = accounts.slice();
    next[i] = { ...next[i], [k]: e.target.value };
    setAccounts(next);
  };
  const addAccount = () => setAccounts([...accounts, { name: `Drive ${accounts.length + 1}`, clientId: '', clientSecret: '', refreshToken: '', folderId: '' }]);
  const removeAccount = (i) => setAccounts(accounts.filter((_, j) => j !== i));
  const saveAccounts = async () => {
    setBusy(true);
    try {
      const items = await api.saveDriveAccounts(accounts.map((a) => ({
        name: a.name,
        clientId: a.clientId || '',
        clientSecret: a.clientSecret === '••••' ? '••••' : (a.clientSecret || ''),
        refreshToken: a.refreshToken === '••••' ? '••••' : (a.refreshToken || ''),
        folderId: a.folderId || '',
      })));
      setAccounts(items);
      load();
      notify('Drive accounts saved.', 'success');
    } catch (err) { notify(err.message, 'error'); }
    setBusy(false);
  };
  const fmtBytes = (b) => b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : b >= 1048576 ? `${(b / 1048576).toFixed(0)} MB` : `${Math.round(b / 1024)} KB`;
  const saveCacheSize = async (e) => {
    e.preventDefault();
    const n = Number(maxMb);
    if (!Number.isFinite(n) || n <= 0) { notify('Enter a valid size in MB.', 'error'); return; }
    try { await api.updateSetting('driveCacheMaxMb', String(Math.round(n))); load(); notify('Cache size updated.', 'success'); }
    catch (err) { notify(err.message, 'error'); }
  };
  const doClearCache = async () => {
    if (!confirm('Clear the entire Drive download cache? Files will be re-fetched from Drive on next download.')) return;
    try { await api.clearCache(); load(); notify('Cache cleared.', 'success'); }
    catch (err) { notify(err.message, 'error'); }
  };
  return (
    <div style={{ display: 'grid', gap: 20, maxWidth: 640, marginTop: 20 }}>
      <div className="card">
        <div className="card-header"><div><h2>Storage backends</h2><p>Local is always on — connect Drive and S3 to offer them per-asset</p></div></div>
        <div className="card-body">
          <p className="muted" style={{ marginBottom: 8 }}>
            <span className="badge success">Local ✓</span>{' '}
            {status?.drive?.configured ? <span className="badge success">Google Drive ✓</span> : <span className="badge warning">Google Drive not connected</span>}{' '}
            {status?.s3?.configured ? <span className="badge success">S3 ✓ {status.s3.bucket}</span> : <span className="badge warning">S3 not connected</span>}
          </p>
        </div>
      </div>
      <div className="card">
        <div className="card-header"><div><h2>Google Drive download cache</h2><p>One Drive fetch serves unlimited users — least-downloaded files auto-delete when full</p></div></div>
        <div className="card-body">
          <p className="muted" style={{ marginBottom: 12 }}>
            {cache ? <>{cache.files} files cached · {fmtBytes(cache.bytes)} used · {cache.hits} total downloads served from cache</> : 'Loading…'}
          </p>
          <form onSubmit={saveCacheSize} style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <div className="field" style={{ marginBottom: 0 }}><span>Max cache size (MB)</span>
              <input className="input" type="number" min="100" value={maxMb} onChange={(e) => setMaxMb(e.target.value)} style={{ width: 140 }} />
            </div>
            <button className="btn btn-secondary btn-sm" type="submit">Save</button>
            <button className="btn btn-ghost btn-sm" type="button" onClick={doClearCache}>Clear cache</button>
          </form>
        </div>
      </div>
      <div className="card">
        <div className="card-header"><div><h2>Amazon S3</h2><p>Works with any S3-compatible store (AWS, Wasabi, etc.)</p></div></div>
        <div className="card-body">
          <form onSubmit={saveS3}>
            <div className="form-grid">
              <div className="field"><span>Bucket</span><input className="input" value={s3.bucket} onChange={s3Set('bucket')} placeholder="my-bucket (blank = keep)" autoComplete="off" /></div>
              <div className="field"><span>Region</span><input className="input" value={s3.region} onChange={s3Set('region')} placeholder="us-east-1" autoComplete="off" /></div>
              <div className="field"><span>Access Key ID</span><input className="input" value={s3.accessKeyId} onChange={s3Set('accessKeyId')} placeholder="blank = keep" autoComplete="off" /></div>
              <div className="field"><span>Secret Access Key</span><input className="input" type="password" value={s3.secretAccessKey} onChange={s3Set('secretAccessKey')} placeholder="blank = keep" autoComplete="new-password" /></div>
              <div className="field full"><span>Custom endpoint (optional, for S3-compatible)</span><input className="input" value={s3.endpoint} onChange={s3Set('endpoint')} placeholder="https://… (blank = AWS)" autoComplete="off" /></div>
            </div>
            <div style={{ marginTop: 14 }}><button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save S3 settings'}</button></div>
          </form>
        </div>
      </div>
      <div className="card">
        <div className="card-header"><div><h2>Google Drive accounts</h2><p>Connect multiple Drives — pick one per asset when uploading</p></div>
          <button className="btn btn-secondary btn-sm" onClick={addAccount}>+ Add account</button></div>
        <div className="card-body" style={{ display: 'grid', gap: 16 }}>
          {!accounts.length && <p className="muted">No Drive accounts connected yet.</p>}
          {accounts.map((a, i) => (
            <div key={i} style={{ border: '1px solid var(--border)', borderRadius: 10, padding: 14, display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <input className="input" value={a.name || ''} onChange={acctSet(i, 'name')} placeholder="Account name" style={{ maxWidth: 200 }} />
                {a.quotaBytes ? <span className="muted">{fmtBytes(a.usedBytes || 0)} / {fmtBytes(a.quotaBytes)} used</span>
                  : a.configured ? <span className="badge success">connected ✓</span>
                  : <span className="badge warning">incomplete</span>}
                <span style={{ flex: 1 }} />
                <button className="btn btn-ghost btn-sm" onClick={() => removeAccount(i)}>Remove</button>
              </div>
              <div className="form-grid">
                <div className="field"><span>Client ID</span><input className="input" value={a.clientId || ''} onChange={acctSet(i, 'clientId')} placeholder="OAuth client ID" autoComplete="off" /></div>
                <div className="field"><span>Client Secret</span><input className="input" type="password" value={a.clientSecret === '••••' ? '' : (a.clientSecret || '')} onChange={acctSet(i, 'clientSecret')} placeholder={a.clientSecret === '••••' ? 'saved — blank = keep' : ''} autoComplete="new-password" /></div>
                <div className="field"><span>Refresh Token</span><input className="input" type="password" value={a.refreshToken === '••••' ? '' : (a.refreshToken || '')} onChange={acctSet(i, 'refreshToken')} placeholder={a.refreshToken === '••••' ? 'saved — blank = keep' : ''} autoComplete="new-password" /></div>
                <div className="field"><span>Folder ID (optional)</span><input className="input" value={a.folderId || ''} onChange={acctSet(i, 'folderId')} placeholder="Drive folder for uploads" autoComplete="off" /></div>
              </div>
            </div>
          ))}
          {!!accounts.length && <div><button className="btn btn-primary" disabled={busy} onClick={saveAccounts}>{busy ? 'Saving…' : 'Save Drive accounts'}</button></div>}
        </div>
      </div>
    </div>
  );
}

/* ---------------- downloads log ---------------- */
function Downloads({ notify }) {
  const [items, setItems] = useState([]);
  const [q, setQ] = useState('');
  const load = () => api.listDownloads(q).then(setItems).catch((e) => notify(e.message, 'error'));
  useEffect(() => { load(); }, []);
  const search = (e) => { e.preventDefault(); load(); };
  return (
    <div>
      <div className="toolbar">
        <form onSubmit={search} className="search"><span className="sicon">⌕</span>
          <input className="input" placeholder="Search user / preset / file…" value={q} onChange={(e) => setQ(e.target.value)} />
        </form>
        <span className="muted">{items.length} downloads</span>
      </div>
      <div className="card"><div className="card-body flush"><div className="table-wrap"><table className="data">
        <thead><tr><th>When</th><th>User</th><th>Preset</th><th>File</th><th>Via</th><th>Size</th></tr></thead>
        <tbody>
          {items.map((d) => (
            <tr key={d._id}>
              <td className="muted">{new Date(d.createdAt).toLocaleString()}</td>
              <td>{d.email || <span className="muted">anonymous</span>}</td>
              <td>{d.presetName}</td>
              <td className="muted">{d.filename}</td>
              <td><code className="tag">{d.backend}</code>{d.cached && <span className="badge success" style={{ marginLeft: 6 }}>cache</span>}</td>
              <td className="muted">{d.bytes >= 1048576 ? `${(d.bytes / 1048576).toFixed(1)} MB` : `${Math.round(d.bytes / 1024)} KB`}</td>
            </tr>
          ))}
          {!items.length && <tr><td colSpan={6}><div className="empty"><div className="big">📥</div>No downloads logged yet.</div></td></tr>}
        </tbody>
      </table></div></div></div>
    </div>
  );
}

/* ---------------- banners (home page slider) ---------------- */
const EMPTY_BANNER = { title: '', subtitle: '', imageUrl: '', linkUrl: '', linkLabel: '', order: 0, active: true };

function BannerManager({ notify }) {
  const [items, setItems] = useState([]);
  const [f, setF] = useState(EMPTY_BANNER);
  const [imageFile, setImageFile] = useState(null);
  const [editing, setEditing] = useState(null); // banner id or null
  const load = () => api.listBanners().then(setItems).catch((e) => notify(e.message, 'error'));
  useEffect(() => { load(); }, []);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const startEdit = (b) => {
    setEditing(b._id);
    setF({ title: b.title || '', subtitle: b.subtitle || '', imageUrl: b.imageUrl || '', linkUrl: b.linkUrl || '', linkLabel: b.linkLabel || '', order: b.order ?? 0, active: b.active !== false });
    setImageFile(null);
  };
  const cancelEdit = () => { setEditing(null); setF(EMPTY_BANNER); setImageFile(null); };
  const submit = async (e) => {
    e.preventDefault();
    if (!f.title.trim() && !f.subtitle.trim()) { notify('Enter a title or subtitle.', 'error'); return; }
    try {
      if (editing) {
        if (imageFile) {
          const form = new FormData();
          form.append('title', f.title);
          form.append('subtitle', f.subtitle);
          form.append('imageUrl', f.imageUrl);
          form.append('linkUrl', f.linkUrl);
          form.append('linkLabel', f.linkLabel);
          form.append('order', String(Number(f.order) || 0));
          form.append('active', f.active ? 'true' : 'false');
          form.append('image', imageFile);
          await api.updateBannerForm(editing, form);
        } else {
          await api.updateBanner(editing, { title: f.title, subtitle: f.subtitle, imageUrl: f.imageUrl, linkUrl: f.linkUrl, linkLabel: f.linkLabel, order: Number(f.order) || 0, active: !!f.active });
        }
        notify('Banner updated.', 'success');
      } else {
        const form = new FormData();
        form.append('title', f.title);
        form.append('subtitle', f.subtitle);
        form.append('imageUrl', f.imageUrl);
        form.append('linkUrl', f.linkUrl);
        form.append('linkLabel', f.linkLabel);
        form.append('order', String(Number(f.order) || 0));
        form.append('active', f.active ? 'true' : 'false');
        if (imageFile) form.append('image', imageFile);
        await api.createBanner(form);
        notify('Banner added — it is live on the desktop home page slider.', 'success');
      }
      cancelEdit();
      load();
    } catch (err) { notify(err.message, 'error'); }
  };
  const remove = async (id) => {
    if (!confirm('Delete this banner?')) return;
    try { await api.deleteBanner(id); load(); } catch (err) { notify(err.message, 'error'); }
  };
  const toggleActive = async (b) => {
    try { await api.updateBanner(b._id, { active: !b.active }); load(); } catch (err) { notify(err.message, 'error'); }
  };
  const move = async (b, dir) => {
    // Swap order with the neighbour in that direction.
    const sorted = [...items].sort((a, b2) => (a.order - b2.order) || (a.createdAt < b2.createdAt ? -1 : 1));
    const i = sorted.findIndex((x) => x._id === b._id);
    const other = sorted[i + dir];
    if (!other) return;
    try {
      await api.updateBanner(b._id, { order: other.order });
      await api.updateBanner(other._id, { order: b.order });
      load();
    } catch (err) { notify(err.message, 'error'); }
  };
  return (
    <div style={{ display: 'grid', gap: 20, maxWidth: 760, marginTop: 20 }}>
      <div className="card">
        <div className="card-header"><div><h2>{editing ? 'Edit banner' : 'Add banner'}</h2><p>Active banners show as a slider on the desktop app home page, lowest order first.</p></div></div>
        <div className="card-body">
          <form onSubmit={submit}>
            <div className="field"><span>Title</span><input className="input" value={f.title} onChange={set('title')} placeholder="Creator fest is live!" /></div>
            <div className="field"><span>Subtitle</span><input className="input" value={f.subtitle} onChange={set('subtitle')} placeholder="30 days free trial" /></div>
            <div className="field"><span>Banner image (upload PNG/JPG)</span><input className="input" type="file" accept="image/*" onChange={(e) => setImageFile(e.target.files[0] || null)} /><span className="hint">Upload wins over the URL below.</span></div>
            <div className="field"><span>…or image URL</span><input className="input" value={f.imageUrl} onChange={set('imageUrl')} placeholder="https://…" /></div>
            <div className="field"><span>Button label (optional)</span><input className="input" value={f.linkLabel} onChange={set('linkLabel')} placeholder="View pack" /></div>
            <div className="field"><span>Button link (optional)</span><input className="input" value={f.linkUrl} onChange={set('linkUrl')} placeholder="https://…" /></div>
            <div style={{ display: 'flex', gap: 16 }}>
              <div className="field" style={{ maxWidth: 140 }}><span>Order</span><input className="input" type="number" value={f.order} onChange={set('order')} /></div>
              <div className="field"><span>Visible</span><label style={{ display: 'flex', gap: 8, alignItems: 'center' }}><input type="checkbox" checked={!!f.active} onChange={set('active')} /> Active (in slider)</label></div>
            </div>
            <div style={{ marginTop: 14, display: 'flex', gap: 10 }}>
              <button className="btn btn-primary" type="submit">{editing ? 'Save changes' : 'Add banner'}</button>
              {editing && <button className="btn btn-secondary" type="button" onClick={cancelEdit}>Cancel</button>}
            </div>
          </form>
        </div>
      </div>
      <div className="card">
        <div className="card-header"><div><h2>Slider order</h2><p>Lowest order shows first. Hidden banners don't appear on the desktop.</p></div></div>
        <div className="card-body flush"><div className="table-wrap"><table className="data">
          <thead><tr><th></th><th>Order</th><th>Title</th><th>Status</th><th></th></tr></thead>
          <tbody>
            {items.map((b) => (
              <tr key={b._id}>
                <td style={{ width: 64 }}>{b.imageUrl ? <img src={b.imageUrl} alt="" style={{ width: 56, height: 32, objectFit: 'cover', borderRadius: 6 }} /> : <span className="muted">—</span>}</td>
                <td className="muted">{b.order ?? 0}</td>
                <td>{b.title || <span className="muted">(no title)</span>}{b.subtitle ? <div className="muted" style={{ fontSize: 12 }}>{b.subtitle}</div> : null}</td>
                <td><button className={`badge ${b.active ? 'success' : ''}`} style={{ cursor: 'pointer', border: 'none' }} onClick={() => toggleActive(b)} title="Toggle active">{b.active ? 'live' : 'hidden'}</button></td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  <button className="btn btn-ghost btn-sm" onClick={() => move(b, -1)} title="Move up">↑</button>
                  <button className="btn btn-ghost btn-sm" onClick={() => move(b, 1)} title="Move down">↓</button>
                  <button className="btn btn-ghost btn-sm" onClick={() => startEdit(b)}>Edit</button>
                  <button className="btn btn-ghost btn-sm" onClick={() => remove(b._id)}>Delete</button>
                </td>
              </tr>
            ))}
            {!items.length && <tr><td colSpan={5}><div className="empty">No banners yet.</div></td></tr>}
          </tbody>
        </table></div></div>
      </div>
    </div>
  );
}

/* ---------------- OTA versions ---------------- */
function VersionManager({ notify }) {
  const [items, setItems] = useState([]);
  const [f, setF] = useState({ version: '', url: '', notes: '', mandatory: false });
  const load = () => api.listVersions().then(setItems).catch((e) => notify(e.message, 'error'));
  useEffect(() => { load(); }, []);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const submit = async (e) => {
    e.preventDefault();
    try {
      await api.publishVersion(f);
      setF({ version: '', url: '', notes: '', mandatory: false });
      load();
      notify('Version published — desktops will prompt to update.', 'success');
    } catch (err) { notify(err.message, 'error'); }
  };
  const remove = async (id) => {
    if (!confirm('Delete this version?')) return;
    try { await api.deleteVersion(id); load(); } catch (err) { notify(err.message, 'error'); }
  };
  return (
    <div style={{ display: 'grid', gap: 20, maxWidth: 640, marginTop: 20 }}>
      <div className="card">
        <div className="card-header"><div><h2>Publish update</h2><p>Desktop apps check this on startup and prompt the user.</p></div></div>
        <div className="card-body">
          <form onSubmit={submit}>
            <div className="field"><span>Version</span><input className="input" value={f.version} onChange={set('version')} placeholder="3.0.7" required /></div>
            <div className="field"><span>Download URL</span><input className="input" value={f.url} onChange={set('url')} placeholder="https://…/Drop-AI-3.0.7-windows.zip" /></div>
            <div className="field"><span>What's new</span><textarea className="textarea" value={f.notes} onChange={set('notes')} rows={3} placeholder="Changelog…" /></div>
            <label className="toggle-row"><input type="checkbox" checked={f.mandatory} onChange={set('mandatory')} /><span>Mandatory update</span></label>
            <div style={{ marginTop: 14 }}><button className="btn btn-primary" type="submit">Publish version</button></div>
          </form>
        </div>
      </div>
      <div className="card">
        <div className="card-header"><div><h2>Published versions</h2></div></div>
        <div className="card-body flush"><div className="table-wrap"><table className="data">
          <thead><tr><th>Version</th><th>Mandatory</th><th>Published</th><th></th></tr></thead>
          <tbody>
            {items.map((v) => (
              <tr key={v._id}>
                <td><code className="tag">{v.version}</code></td>
                <td>{v.mandatory ? <span className="badge warning">yes</span> : <span className="muted">no</span>}</td>
                <td className="muted">{new Date(v.createdAt).toLocaleString()}</td>
                <td><button className="btn btn-ghost btn-sm" onClick={() => remove(v._id)}>Delete</button></td>
              </tr>
            ))}
            {!items.length && <tr><td colSpan={4}><div className="empty">No versions published.</div></td></tr>}
          </tbody>
        </table></div></div>
      </div>
    </div>
  );
}

/* ---------------- AI chatbox settings ---------------- */
function ChatboxSettings({ notify }) {
  const [keys, setKeys] = useState('');
  const [model, setModel] = useState('');
  const [apiUrl, setApiUrl] = useState('');
  const [tokenPrice, setTokenPrice] = useState('');
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    api.getSettings().then((s) => {
      const items = s.items || {};
      setKeys(Array.isArray(items.llmApiKeys) ? items.llmApiKeys.join('\n') : '');
      setModel(items.llmModel || '');
      setApiUrl(items.llmApiUrl || '');
      setTokenPrice(items.tokenPricePer1k !== undefined && items.tokenPricePer1k !== null ? String(items.tokenPricePer1k) : '');
      setLoaded(true);
    }).catch((e) => notify(e.message, 'error'));
  }, []);
  const save = async (e) => {
    e.preventDefault();
    try {
      const arr = keys.split('\n').map((k) => k.trim()).filter(Boolean);
      await api.updateSetting('llmApiKeys', arr);
      if (model.trim()) await api.updateSetting('llmModel', model.trim());
      if (apiUrl.trim()) await api.updateSetting('llmApiUrl', apiUrl.trim());
      if (tokenPrice !== '') await api.updateSetting('tokenPricePer1k', Number(tokenPrice) || 0);
      notify('Chatbox settings saved.', 'success');
    } catch (err) { notify(err.message, 'error'); }
  };
  if (!loaded) return <p className="muted">Loading…</p>;
  return (
    <div className="card" style={{ maxWidth: 640, marginTop: 20 }}>
      <div className="card-header"><div><h2>AI chatbox</h2><p>Pool of LLM API keys — requests round-robin across them. Pro users only.</p></div></div>
      <div className="card-body">
        <form onSubmit={save}>
          <div className="field"><span>API keys (one per line)</span><textarea className="textarea" value={keys} onChange={(e) => setKeys(e.target.value)} rows={4} placeholder="sk-…" autoComplete="off" /><span className="hint">Existing keys are hidden — paste the full list to replace.</span></div>
          <div className="field"><span>Model</span><input className="input" value={model} onChange={(e) => setModel(e.target.value)} placeholder="gpt-4o-mini" /></div>
          <div className="field"><span>API base URL</span><input className="input" value={apiUrl} onChange={(e) => setApiUrl(e.target.value)} placeholder="https://api.openai.com/v1" /></div>
          <div className="field"><span>Your sell price per 1k tokens (₹ — for margin math)</span><input className="input" type="number" min="0" step="0.01" value={tokenPrice} onChange={(e) => setTokenPrice(e.target.value)} placeholder="e.g. 2.50" /><span className="hint">What you charge users per 1,000 chat tokens — your cost sits with the LLM provider.</span></div>
          <div style={{ marginTop: 14 }}><button className="btn btn-primary" type="submit">Save</button></div>
        </form>
      </div>
    </div>
  );
}

/* ---------------- app shell ---------------- */
const TABS = [
  { id: 'dashboard', label: 'Dashboard', icon: '📊', section: 'General' },
  { id: 'presets', label: 'Presets', icon: '📦', section: 'Library' },
  { id: 'categories', label: 'Categories', icon: '🗂️', section: 'Library' },
  { id: 'users', label: 'Users', icon: '👥', section: 'Billing' },
  { id: 'chataccess', label: 'Chat access', icon: '✅', section: 'Billing' },
  { id: 'plans', label: 'Plans & payments', icon: '💳', section: 'Billing' },
  { id: 'downloads', label: 'Downloads', icon: '📥', section: 'Library' },
  { id: 'banner', label: 'Banners', icon: '📢', section: 'Engage' },
  { id: 'chatbox', label: 'AI chatbox', icon: '💬', section: 'Engage' },
  { id: 'versions', label: 'App updates', icon: '🔄', section: 'Engage' },
  { id: 'devices', label: 'Devices', icon: '💻', section: 'Access' },
  { id: 'ipblocks', label: 'IP blocks', icon: '🚫', section: 'Access' },
  { id: 'settings', label: 'Settings', icon: '⚙️', section: 'General' },
];

const TAB_TITLES = {
  dashboard: ['Dashboard', 'Overview of your preset library'],
  presets: ['Presets', 'Upload and manage downloadable presets'],
  categories: ['Categories', 'Organize presets — becomes Library chips in the app'],
  users: ['Users', 'Subscriptions — grant trials, set plans, block'],
  chataccess: ['Chat access', 'Review paid users — approve to unlock the AI chatbox'],
  plans: ['Plans & payments', 'Pricing and payment history'],
  downloads: ['Downloads', 'Who downloaded what — the agent\u2019s request log'],
  banner: ['Banners', 'Slider banners on the desktop home page — lowest order first'],
  chatbox: ['AI chatbox', 'LLM key pool for the Pro chatbox'],
  versions: ['App updates', 'Publish new desktop versions for OTA'],
  devices: ['Devices', 'Desktop apps that checked in'],
  ipblocks: ['IP blocks', 'Block abusive IPs'],
  settings: ['Settings', 'Gateways and runtime options'],
};

export default function App() {
  const [authed, setAuthed] = useState(!!api.key());
  const [tab, setTab] = useState('dashboard');
  const [types, setTypes] = useState([]);
  const [cats, setCats] = useState([]);
  const { toasts, notify } = useToasts();

  useEffect(() => {
    if (!authed) return;
    api.checkKey()
      .then(() => Promise.all([api.types().catch(() => []), api.listCategories().catch(() => [])]))
      .then(([t, c]) => { setTypes(t); setCats(c); })
      .catch(() => { api.logout(); setAuthed(false); });
  }, [authed ]);

  if (!authed) return (<><Login onLogin={() => setAuthed(true)} /><Toasts toasts={toasts} /></>);
  const [title, sub] = TAB_TITLES[tab];
  let lastSection = '';
  return (
    <div className="admin-shell">
      <aside className="sidebar">
        <div className="sidebar-brand"><div className="logo">D</div><span>Drop AI · Library</span></div>
        <nav className="sidebar-nav">
          {TABS.map((t) => {
            const head = t.section !== lastSection ? <div className="sidebar-section" key={'s-' + t.id}>{t.section}</div> : null;
            lastSection = t.section;
            return (
              <div key={t.id}>{head}
                <button className={`sidebar-link ${tab === t.id ? 'active' : ''}`} onClick={() => setTab(t.id)}>
                  <span className="icon">{t.icon}</span>{t.label}
                </button>
              </div>
            );
          })}
        </nav>
        <div className="sidebar-foot">
          <button className="sidebar-link" onClick={() => { api.logout(); setAuthed(false); }}>
            <span className="icon">↩</span>Sign out
          </button>
        </div>
      </aside>
      <div className="main">
        <div className="topbar">
          <div><h1>{title}</h1><p className="sub">{sub}</p></div>
          <a className="btn btn-secondary btn-sm" href="/api/health" target="_blank" rel="noreferrer">API status</a>
        </div>
        <div className="content">
          {tab === 'dashboard' && <Dashboard notify={notify} />}
          {tab === 'presets' && <Presets types={types} cats={cats} notify={notify} />}
          {tab === 'categories' && <Categories notify={notify} onChanged={setCats} />}
          {tab === 'users' && <Users notify={notify} />}
          {tab === 'chataccess' && <ChatAccess notify={notify} />}
          {tab === 'plans' && <Plans notify={notify} />}
          {tab === 'downloads' && <Downloads notify={notify} />}
          {tab === 'banner' && <BannerManager notify={notify} />}
          {tab === 'chatbox' && <ChatboxSettings notify={notify} />}
          {tab === 'versions' && <VersionManager notify={notify} />}
          {tab === 'devices' && <Devices notify={notify} />}
          {tab === 'ipblocks' && <IpBlocks notify={notify} />}
          {tab === 'settings' && <><Settings notify={notify} /><StorageSettings notify={notify} /></>}
        </div>
      </div>
      <Toasts toasts={toasts} />
    </div>
  );
}
