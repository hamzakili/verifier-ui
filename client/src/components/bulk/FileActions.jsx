import { useEffect, useState } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { api } from '../../lib/api';
import { folderLabel, formatBytes, normalizeFileNameInput, validateFolderNameInput } from '../../lib/bulkJobs';
import { formatNumber } from '../../lib/format';
import Modal from '../Modal';

/**
 * Rename dialog shared by folders and files. `validate(value)` returns { name, error } (the name that
 * will be sent, or a message to show); `save(name)` performs the request and resolves with the result.
 */
function RenameDialog({ open, title, label, hint, initial, maxLength, validate, save, onDone, onClose }) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (open) {
      setValue(initial || '');
      setError(null);
    }
  }, [open, initial]);

  const submit = async (e) => {
    e?.preventDefault();
    const { name, error: problem } = validate(value);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await save(name);
      onDone?.(result);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={busy ? undefined : onClose}
      title={title}
      footer={
        <>
          <button className="btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn-primary" onClick={submit} disabled={busy}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />} Save
          </button>
        </>
      }
    >
      <form onSubmit={submit}>
        <label htmlFor="rename-input" className="label">{label}</label>
        <input
          id="rename-input"
          className="input"
          maxLength={maxLength}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            if (error) setError(null);
          }}
          aria-invalid={Boolean(error)}
        />
        {hint && <p className="mt-1 text-xs text-slate-500">{hint}</p>}
        {error && <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">{error}</p>}
      </form>
    </Modal>
  );
}

/** Rename an ordinary folder (job output folders are renamed through their job). */
export function RenameFolderModal({ folder, onClose, onRenamed }) {
  return (
    <RenameDialog
      open={Boolean(folder)}
      title="Rename folder"
      label="Folder name"
      hint={'Up to 80 characters. Not allowed: / \\ : * ? " < > |'}
      initial={folder?.folder_name}
      maxLength={80}
      validate={(v) => ({ name: v.replace(/\s+/g, ' ').trim(), error: validateFolderNameInput(v) })}
      save={(name) => api.renameFolder(folder.id, { folder_name: name }).then((r) => r.folder)}
      onDone={onRenamed}
      onClose={onClose}
    />
  );
}

/** Rename a result file: only its name changes (contents and download link stay the same). */
export function RenameFileModal({ file, onClose, onRenamed }) {
  return (
    <RenameDialog
      open={Boolean(file)}
      title="Rename file"
      label="File name"
      hint="Downloads use this name. “.csv” is added if you leave it out."
      initial={file?.file_name}
      maxLength={120}
      validate={normalizeFileNameInput}
      save={(name) => api.renameFile(file.id, name).then((r) => r.file)}
      onDone={onRenamed}
      onClose={onClose}
    />
  );
}

const plural = (n, one, many = `${one}s`) => `${formatNumber(n)} ${n === 1 ? one : many}`;

/**
 * Delete a folder at any level, including a top-level parent. Asks the server what would be removed
 * first (delete-check):
 * - an empty folder is a simple confirm;
 * - a folder with contents is deleted recursively: the dialog lists how many nested folders and files
 *   go with it, names the finished bulk jobs whose result files are removed (their job records and
 *   verification results stay), and needs an explicit tick;
 * - a folder used by a job that has not finished explains why it cannot be deleted.
 * Nothing is deleted without the user's confirmation, and the server re-checks all of it.
 */
export function DeleteFolderModal({ folder, onClose, onDeleted }) {
  const [check, setCheck] = useState(null);
  const [error, setError] = useState(null);
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!folder) return undefined;
    let stale = false;
    setCheck(null);
    setError(null);
    setAck(false);
    api
      .folderDeleteCheck(folder.id)
      .then((r) => !stale && setCheck(r))
      .catch((err) => !stale && setError(err.message));
    return () => {
      stale = true;
    };
  }, [folder]);

  const hasContents = check && (check.subfolder_count > 0 || check.file_count > 0);
  const finishedJobs = check?.jobs?.filter((j) => j.finished) ?? [];
  const needsAck = hasContents || finishedJobs.length > 0;
  const canSubmit = check?.can_delete && (!needsAck || ack) && !busy;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.deleteFolder(folder.id, { recursive: Boolean(hasContents) });
      onDeleted?.(folder, r);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const name = folder ? folderLabel(folder) : '';
  const kind = folder && !folder.parent_folder_id ? 'top-level folder' : 'folder';
  return (
    <Modal
      open={Boolean(folder)}
      onClose={busy ? undefined : onClose}
      title="Delete folder?"
      description={name ? `“${name}”` : ''}
      footer={
        <>
          <button className="btn-secondary" onClick={onClose} disabled={busy}>{check && !check.can_delete ? 'Close' : 'Cancel'}</button>
          {check?.can_delete && (
            <button className="btn bg-red-600 text-white hover:bg-red-700 disabled:opacity-50" onClick={submit} disabled={!canSubmit}>
              {busy && <Loader2 className="h-4 w-4 animate-spin" />} {hasContents ? 'Delete folder and contents' : 'Delete'}
            </button>
          )}
        </>
      }
    >
      {!check && !error && <p className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> Checking what is inside…</p>}
      {check && !check.can_delete && (
        <div className="space-y-2 text-sm">
          <p className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-amber-900">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {check.reason}
          </p>
          <p className="text-slate-600">Nothing was deleted. Inside: {plural(check.subfolder_count, 'folder')} and {plural(check.file_count, 'file')}.</p>
        </div>
      )}
      {check?.can_delete && !hasContents && (
        <p className="text-sm text-slate-700">This {kind} is empty. Only the folder itself will be removed.</p>
      )}
      {check?.can_delete && hasContents && (
        <div className="space-y-3 text-sm text-slate-700">
          <p className="flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-red-800">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              This {kind} is not empty. Deleting it is <strong>recursive</strong>: everything inside is deleted with it. This cannot be undone.
            </span>
          </p>
          <ul className="list-disc space-y-1 pl-6">
            <li>{plural(check.subfolder_count, 'nested folder')} (at every level below this one)</li>
            <li>{plural(check.file_count, 'file')}{check.total_bytes ? ` (${formatBytes(check.total_bytes)})` : ''}, removed from storage and no longer downloadable</li>
          </ul>
        </div>
      )}
      {check?.can_delete && finishedJobs.length > 0 && (
        <div className="mt-3 space-y-1 text-sm text-slate-700">
          <p>
            {finishedJobs.length === 1 ? 'A finished bulk job wrote its results here:' : `${formatNumber(finishedJobs.length)} finished bulk jobs wrote their results here:`}
          </p>
          <ul className="list-disc pl-6">
            {finishedJobs.slice(0, 5).map((j) => <li key={j.id} className="truncate">{j.display_name}</li>)}
            {finishedJobs.length > 5 && <li>and {formatNumber(finishedJobs.length - 5)} more</li>}
          </ul>
          <p className="text-slate-500">
            The jobs stay in Bulk Jobs and History with their counts and verification results. Their result files are deleted, and their batches can no longer be retried.
          </p>
        </div>
      )}
      {check?.can_delete && needsAck && (
        <label className="mt-3 flex items-start gap-2 text-sm text-slate-700">
          <input type="checkbox" className="mt-0.5" checked={ack} onChange={(e) => setAck(e.target.checked)} />
          <span>I understand that {hasContents ? 'this folder and everything inside it' : 'this folder'} will be permanently deleted.</span>
        </label>
      )}
      {error && <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">{error}</p>}
    </Modal>
  );
}

/** Delete one result file after confirmation. The job keeps its verification results. */
export function DeleteFileModal({ file, onClose, onDeleted }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (file) setError(null);
  }, [file]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.deleteFile(file.id);
      onDeleted?.(file, r);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={Boolean(file)}
      onClose={busy ? undefined : onClose}
      title="Delete file?"
      description={file ? `“${file.file_name}”` : ''}
      footer={
        <>
          <button className="btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn bg-red-600 text-white hover:bg-red-700" onClick={submit} disabled={busy}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />} Delete
          </button>
        </>
      }
    >
      <p className="text-sm text-slate-700">
        The file is removed permanently and can no longer be downloaded. The verification results stay with their bulk job.
      </p>
      {error && <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">{error}</p>}
    </Modal>
  );
}
