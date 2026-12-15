import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Folder, FolderOpen, FolderPlus, FileText, Download, Trash2, ChevronRight, Loader2, Layers, Pencil } from 'lucide-react';
import { api, downloadFromApi, downloadPaths } from '../lib/api';
import { useToast } from '../context/ToastContext';
import { folderLabel, formatBytes, jobLabel } from '../lib/bulkJobs';
import { formatDateTime, formatNumber } from '../lib/format';
import { CreateFolderModal } from '../components/bulk/FolderPicker';
import { JobStatusPill } from '../components/bulk/StatusPill';
import RenameJobModal from '../components/bulk/RenameJobModal';
import { DeleteFileModal, DeleteFolderModal, RenameFileModal, RenameFolderModal } from '../components/bulk/FileActions';
import ActionMenu from '../components/ActionMenu';
import EmptyState from '../components/EmptyState';

/** "Folders / Files": browse the logical folders that hold verification results. */
export default function Files() {
  const { folderId } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const [state, setState] = useState({ loading: true, error: null, folder: null, subfolders: [], files: [], breadcrumb: [], job: null, verifiedJobs: 0 });
  const [creating, setCreating] = useState(false);
  const [renamingJob, setRenamingJob] = useState(null); // job output folder: { id: job id, display_name }
  const [renamingFolder, setRenamingFolder] = useState(null);
  const [deletingFolder, setDeletingFolder] = useState(null);
  const [renamingFile, setRenamingFile] = useState(null);
  const [deletingFile, setDeletingFile] = useState(null);

  const load = useCallback(async () => {
    // A refresh after an edit keeps the table on screen; only the first load shows the spinner.
    setState((s) => {
      const sameView = folderId ? s.folder?.id === folderId : !s.folder && !s.error;
      return sameView ? s : { ...s, loading: true };
    });
    try {
      if (folderId) {
        const r = await api.folder(folderId);
        setState({ loading: false, error: null, folder: r.folder, subfolders: r.subfolders, files: r.files, breadcrumb: r.breadcrumb, job: r.job, verifiedJobs: r.verified_only?.job_count ?? 0 });
      } else {
        const r = await api.folders();
        setState({ loading: false, error: null, folder: null, subfolders: r.folders.filter((f) => !f.parent_folder_id), files: [], breadcrumb: [], job: null, verifiedJobs: 0 });
      }
    } catch (err) {
      setState((s) => ({ ...s, loading: false, error: err }));
    }
  }, [folderId]);

  useEffect(() => {
    load();
  }, [load]);

  // --- apply changes at once (the server has already saved them; a refresh shows the same) ---

  const applyJobRename = (job) => {
    const label = jobLabel(job);
    const relabel = (f) => (f && f.job_id === job.id ? { ...f, display_name: label } : f);
    setState((s) => ({
      ...s,
      folder: relabel(s.folder),
      subfolders: s.subfolders.map(relabel),
      job: s.job && s.job.id === job.id ? { ...s.job, display_name: label } : s.job,
      breadcrumb: s.breadcrumb.map((b) => (s.folder?.job_id === job.id && b.id === s.folder.id ? { ...b, display_name: label } : b)),
    }));
    toast.success(`Renamed to “${label}”.`);
    load();
  };

  const applyFolderRename = (folder) => {
    const merge = (f) => (f && f.id === folder.id ? { ...f, ...folder } : f);
    setState((s) => ({
      ...s,
      folder: merge(s.folder),
      subfolders: s.subfolders.map(merge),
      breadcrumb: s.breadcrumb.map((b) => (b.id === folder.id ? { ...b, folder_name: folder.folder_name, display_name: folderLabel(folder) } : b)),
    }));
    toast.success(`Folder renamed to “${folder.folder_name}”.`);
    load(); // re-read from the server: counts, paths and breadcrumb exactly as stored
  };

  const applyFileRename = (file) => {
    setState((s) => ({ ...s, files: s.files.map((f) => (f.id === file.id ? { ...f, file_name: file.file_name, updated_at: file.updated_at } : f)) }));
    toast.success(`File renamed to “${file.file_name}”.`);
    load();
  };

  const cleanupNote = (r) => (r?.storage_cleanup === 'partial' ? ' Some stored data could not be removed and was logged for cleanup.' : '');

  const onFolderDeleted = (folder, r) => {
    const what = r?.deleted_folders > 1 || r?.deleted_files ? ` with ${r.deleted_folders - 1} nested folder(s) and ${r.deleted_files} file(s)` : '';
    toast.success(`Folder “${folderLabel(folder)}” deleted${what}.${cleanupNote(r)}`);
    if (folder.id === folderId) {
      // The open folder itself (e.g. a top-level parent) was deleted: go up to where it was.
      navigate(folder.parent_folder_id ? `/files/${folder.parent_folder_id}` : '/files', { replace: true });
    } else {
      setState((s) => ({ ...s, subfolders: s.subfolders.filter((f) => f.id !== folder.id) }));
      load();
    }
  };

  const onFileDeleted = (file, r) => {
    setState((s) => ({ ...s, files: s.files.filter((f) => f.id !== file.id) }));
    toast.success(`File “${file.file_name}” deleted.${cleanupNote(r)}`);
    load();
  };

  const folderActions = (f) => [
    {
      label: 'Rename',
      icon: Pencil,
      disabled: f.is_job_folder && !f.job_id,
      onSelect: () => (f.job_id ? setRenamingJob({ id: f.job_id, display_name: folderLabel(f) }) : setRenamingFolder(f)),
    },
    { label: 'Delete', icon: Trash2, danger: true, onSelect: () => setDeletingFolder(f) },
  ];

  const fileActions = (f) => [
    { label: 'Rename', icon: Pencil, onSelect: () => setRenamingFile(f) },
    { label: 'Delete', icon: Trash2, danger: true, onSelect: () => setDeletingFile(f) },
  ];

  const isEmpty = !state.loading && state.subfolders.length === 0 && state.files.length === 0;
  const downloadVerified = (path) => downloadFromApi(path, 'verified_only.csv').catch((e) => toast.error(e.message));

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-1 text-sm text-slate-500">
            <Link to="/files" className="hover:text-slate-800">My Verification Files</Link>
            {state.breadcrumb.map((b) => (
              <span key={b.id} className="flex items-center gap-1">
                <ChevronRight className="h-3.5 w-3.5" />
                <Link to={`/files/${b.id}`} className="inline-block max-w-[16rem] truncate align-bottom hover:text-slate-800">{folderLabel(b)}</Link>
              </span>
            ))}
          </nav>
          <h1 className="mt-1 truncate text-xl font-semibold tracking-tight text-slate-900" title={state.folder?.is_job_folder ? `Folder ${state.folder.folder_name}` : undefined}>
            {state.folder ? folderLabel(state.folder) : 'Folders / Files'}
          </h1>
          {state.folder?.description && <p className="text-sm text-slate-500">{state.folder.description}</p>}
        </div>
        <div className="flex items-center gap-2">
          {state.folder && !state.folder.is_job_folder && state.verifiedJobs > 0 && (
            <button
              className="btn-secondary"
              onClick={() => downloadVerified(downloadPaths.folderVerified(state.folder.id))}
              title={`Deliverable (valid) addresses from the ${state.verifiedJobs} bulk job(s) in this folder, in one CSV`}
            >
              <Download className="h-4 w-4" /> Verified only
            </button>
          )}
          {!state.folder?.is_job_folder && (
            <button className="btn-primary" onClick={() => setCreating(true)}><FolderPlus className="h-4 w-4" /> {state.folder ? 'New Subfolder' : 'Create New Folder'}</button>
          )}
          {state.folder && <ActionMenu label={`Actions for ${folderLabel(state.folder)}`} items={folderActions(state.folder)} />}
        </div>
      </div>

      {state.job && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-100 bg-indigo-50/60 px-4 py-3 text-sm">
          <span className="flex items-center gap-2 text-slate-700"><Layers className="h-4 w-4 text-indigo-600" /> Output of bulk job <span className="max-w-[24rem] truncate font-medium text-slate-900">{jobLabel(state.job)}</span> <JobStatusPill status={state.job.status} /></span>
          <span className="flex items-center gap-3">
            <button
              type="button"
              className="inline-flex items-center gap-1 font-medium text-indigo-700 hover:underline"
              onClick={() => downloadVerified(downloadPaths.jobVerified(state.job.id))}
              title="Deliverable (valid) addresses only, from every batch"
            >
              <Download className="h-4 w-4" /> Verified only
            </button>
            <Link to={`/bulk-jobs/${state.job.id}`} className="font-medium text-indigo-700 hover:underline">Open job</Link>
          </span>
        </div>
      )}

      <section className="card overflow-hidden">
        {state.loading ? (
          <p className="flex items-center gap-2 p-6 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>
        ) : state.error ? (
          <EmptyState icon={Folder} title={state.error.status === 404 ? 'Folder not found' : 'Could not load folders'} description={state.error.message} action={<Link to="/files" className="btn-secondary">My Verification Files</Link>} />
        ) : isEmpty ? (
          <EmptyState
            icon={FolderOpen}
            title={state.folder ? 'This folder is empty' : 'No folders yet'}
            description={state.folder ? 'Choose it as the destination of a bulk verification job, or add a subfolder.' : 'Create a folder, then pick it as the destination of a bulk verification job.'}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-100">
              <thead className="bg-slate-50">
                <tr>
                  <th className="th">Name</th>
                  <th className="th">Contents</th>
                  <th className="th">Updated</th>
                  <th className="th text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {state.subfolders.map((f) => (
                  <tr key={f.id} className="hover:bg-slate-50/60">
                    <td className="td max-w-[28rem]">
                      <Link
                        to={`/files/${f.id}`}
                        className="flex min-w-0 items-center gap-2 font-medium text-slate-900 hover:text-indigo-700"
                        title={f.is_job_folder ? `${folderLabel(f)} (folder ${f.folder_name})` : folderLabel(f)}
                      >
                        {f.is_job_folder ? <Layers className="h-4 w-4 shrink-0 text-indigo-500" /> : <Folder className="h-4 w-4 shrink-0 text-amber-500" />}
                        <span className="truncate">{folderLabel(f)}</span>
                      </Link>
                      {f.description && <p className="ml-6 truncate text-xs text-slate-500">{f.description}</p>}
                    </td>
                    <td className="td text-slate-500">{formatNumber(f.subfolder_count)} folders · {formatNumber(f.file_count)} files</td>
                    <td className="td whitespace-nowrap text-slate-500">{formatDateTime(f.updated_at)}</td>
                    <td className="td whitespace-nowrap text-right">
                      <ActionMenu label={`Actions for ${folderLabel(f)}`} items={folderActions(f)} />
                    </td>
                  </tr>
                ))}
                {state.files.map((f) => (
                  <tr key={f.id} className="hover:bg-slate-50/60">
                    <td className="td max-w-[28rem]">
                      <span className="flex min-w-0 items-center gap-2 text-slate-900" title={f.file_name}>
                        <FileText className="h-4 w-4 shrink-0 text-slate-400" /><span className="truncate">{f.file_name}</span>
                      </span>
                    </td>
                    <td className="td text-slate-500">{formatBytes(f.size_bytes)}{f.row_count != null && ` · ${formatNumber(f.row_count)} rows`}</td>
                    <td className="td whitespace-nowrap text-slate-500">{formatDateTime(f.updated_at)}</td>
                    <td className="td whitespace-nowrap text-right">
                      <button className="btn-ghost px-2 py-1" onClick={() => downloadFromApi(downloadPaths.file(f.id), f.file_name).catch((e) => toast.error(e.message))} aria-label={`Download ${f.file_name}`} title="Download">
                        <Download className="h-4 w-4" />
                      </button>
                      <ActionMenu label={`Actions for ${f.file_name}`} items={fileActions(f)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <CreateFolderModal
        open={creating}
        parent={state.folder}
        onClose={() => setCreating(false)}
        onCreated={(f) => {
          toast.success(`Folder “${f.folder_name}” created.`);
          load();
        }}
      />
      <RenameJobModal job={renamingJob} onClose={() => setRenamingJob(null)} onRenamed={applyJobRename} />
      <RenameFolderModal folder={renamingFolder} onClose={() => setRenamingFolder(null)} onRenamed={applyFolderRename} />
      <DeleteFolderModal folder={deletingFolder} onClose={() => setDeletingFolder(null)} onDeleted={onFolderDeleted} />
      <RenameFileModal file={renamingFile} onClose={() => setRenamingFile(null)} onRenamed={applyFileRename} />
      <DeleteFileModal file={deletingFile} onClose={() => setDeletingFile(null)} onDeleted={onFileDeleted} />
    </div>
  );
}
