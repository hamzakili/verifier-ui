import { useEffect, useState } from 'react';
import { AlertTriangle, Copy, Loader2 } from 'lucide-react';
import { api } from '../../lib/api';
import { folderDeleteConfirmed, folderLabel, formatBytes, normalizeFileNameInput, validateFolderNameInput } from '../../lib/bulkJobs';
import { copyText } from '../../lib/clipboard';
import { useToast } from '../../context/ToastContext';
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
 * first (delete-check) and shows a short summary: nested folders, files and their size, and any
 * finished bulk jobs whose result files go with it. The user confirms by typing the exact folder
 * name (a Copy button copies it); Delete stays disabled until it matches exactly. A folder used by a
 * job that has not finished cannot be deleted, and the dialog says why. The server re-checks all of it.
 */
export function DeleteFolderModal({ folder, onClose, onDeleted }) {
  const toast = useToast();
  const [check, setCheck] = useState(null);
  const [error, setError] = useState(null);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // Every open starts clean, and closing clears the typed name.
    setTyped('');
    setCheck(null);
    setError(null);
    if (!folder) return undefined;
    let stale = false;
    api
      .folderDeleteCheck(folder.id)
      .then((r) => !stale && setCheck(r))
      .catch((err) => !stale && setError(err.message));
    return () => {
      stale = true;
    };
  }, [folder]);

  const name = folder ? folderLabel(folder) : '';
  const hasContents = check && (check.subfolder_count > 0 || check.file_count > 0);
  const finishedJobs = check?.jobs?.filter((j) => j.finished) ?? [];
  const confirmed = folderDeleteConfirmed(typed, name);
  const canSubmit = Boolean(check?.can_delete) && confirmed && !busy;

  const close = () => {
    setTyped('');
    onClose();
  };

  const copyName = async () => {
    if (await copyText(name)) toast.info('Copied');
    else toast.error('Could not copy. Select the name and copy it instead.');
  };

  const submit = async (e) => {
    e?.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.deleteFolder(folder.id, { recursive: Boolean(hasContents) });
      onDeleted?.(folder, r);
      close();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={Boolean(folder)}
      onClose={busy ? undefined : close}
      title="Delete folder?"
      footer={
        <>
          <button className="btn-secondary" onClick={close} disabled={busy}>Cancel</button>
          {check?.can_delete && (
            <button className="btn bg-red-600 text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50" onClick={submit} disabled={!canSubmit}>
              {busy && <Loader2 className="h-4 w-4 animate-spin" />} Delete folder and contents
            </button>
          )}
        </>
      }
    >
      <div className="space-y-3 text-sm text-slate-700">
        <div className="flex items-center gap-2">
          <span className="text-slate-500">Folder name:</span>
          <code className="min-w-0 truncate rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-900" title={name}>{name}</code>
          <button type="button" className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800" onClick={copyName} aria-label="Copy folder name" title="Copy folder name">
            <Copy className="h-4 w-4" />
          </button>
        </div>

        {!check && !error && <p className="flex items-center gap-2 text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> Checking what is inside…</p>}

        {check && !check.can_delete && (
          <p className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-amber-900">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {check.reason}
          </p>
        )}

        {check?.can_delete && (
          <>
            <p className="flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-red-800">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                {hasContents
                  ? <>Deletes this folder and everything inside it: {plural(check.subfolder_count, 'nested folder')}, {plural(check.file_count, 'file')}{check.total_bytes ? ` (${formatBytes(check.total_bytes)})` : ''}. This cannot be undone.</>
                  : 'This folder is empty. Only the folder itself is deleted. This cannot be undone.'}
              </span>
            </p>
            {finishedJobs.length > 0 && (
              <div className="space-y-1">
                <p>{finishedJobs.length === 1 ? 'A finished bulk job wrote results here:' : `${formatNumber(finishedJobs.length)} finished bulk jobs wrote results here:`}</p>
                <ul className="list-disc pl-6">
                  {finishedJobs.slice(0, 5).map((j) => <li key={j.id} className="truncate">{j.display_name}</li>)}
                  {finishedJobs.length > 5 && <li>and {formatNumber(finishedJobs.length - 5)} more</li>}
                </ul>
                <p className="text-slate-500">
                  The jobs stay in Bulk Jobs and History with their counts and verification results. Their result files are deleted and can no longer be downloaded, and those batches can no longer be retried.
                </p>
              </div>
            )}
            <form onSubmit={submit}>
              <label htmlFor="delete-folder-confirm" className="label">Type the folder name to confirm</label>
              <input
                id="delete-folder-confirm"
                className="input"
                placeholder="Enter folder name to confirm"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                aria-invalid={typed !== '' && !confirmed}
                disabled={busy}
              />
              {typed !== '' && !confirmed && <p className="mt-1 text-xs text-slate-500">The name does not match yet (it is case-sensitive).</p>}
            </form>
          </>
        )}

        {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-red-700" role="alert">{error}</p>}
      </div>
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
