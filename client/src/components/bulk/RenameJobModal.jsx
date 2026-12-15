import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { api } from '../../lib/api';
import { MAX_JOB_NAME, jobLabel, validateJobName } from '../../lib/bulkJobs';
import Modal from '../Modal';

/**
 * Rename a bulk verification job. Only the user-facing name changes: the job's internal ID,
 * folder, result files and downloads stay exactly as they are.
 * job: { id, display_name?, job_name? }. Calls onRenamed(updatedJob) after the server saved it.
 */
export default function RenameJobModal({ job, onClose, onRenamed }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (job) {
      setName(jobLabel(job));
      setError(null);
    }
  }, [job]);

  const submit = async (e) => {
    e?.preventDefault();
    const problem = validateJobName(name);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await api.renameVerificationJob(job.id, name.replace(/\s+/g, ' ').trim());
      onRenamed?.(r.job);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={Boolean(job)}
      onClose={busy ? undefined : onClose}
      title="Rename job"
      description="Only the name you see changes. Results, files and downloads stay the same."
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
        <label htmlFor="job-display-name" className="label">Job name</label>
        <input
          id="job-display-name"
          className="input"
          maxLength={MAX_JOB_NAME}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            if (error) setError(null);
          }}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? 'job-display-name-error' : undefined}
          placeholder="e.g. Customer Leads – December 14"
        />
        <p className="mt-1 text-xs text-slate-500">Up to {MAX_JOB_NAME} characters.</p>
        {error && <p id="job-display-name-error" className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">{error}</p>}
      </form>
    </Modal>
  );
}
