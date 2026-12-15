/**
 * Browser -> Express proxy. The browser never sees the NeverBounce secret key.
 * The preferred mode (live/mock) is sent as a header; the server falls back to
 * mock automatically if no API key is configured.
 */
import { authHeader, notifyAuthRequired } from './auth';

const API_BASE = import.meta.env.VITE_API_BASE || '';

let preferredMode = 'live';
export function setApiMode(mode) {
  preferredMode = mode;
}

export class ApiRequestError extends Error {
  constructor(message, { status = 0, code = 'unknown', retryable = false } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

async function request(path, { method = 'GET', body, signal } = {}) {
  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      signal,
      headers: {
        Accept: 'application/json',
        'x-verifier-mode': preferredMode,
        ...authHeader(),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new ApiRequestError('Cannot reach the verifier server. Make sure it is running (npm run dev).', {
      code: 'network_error',
      retryable: true,
    });
  }

  let data = null;
  const text = await res.text();
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // Non-JSON: usually the Vite proxy reporting the backend is down.
  }

  if (res.status === 401) notifyAuthRequired(data?.error?.code || 'unauthenticated');
  if (!res.ok) {
    const fallback =
      res.status === 502 || res.status === 503 || res.status === 504 || (res.status === 500 && !data)
        ? 'The verifier server is unavailable. Make sure it is running on port 4000.'
        : `Request failed (HTTP ${res.status}).`;
    throw new ApiRequestError(data?.error?.message || fallback, {
      status: res.status,
      code: data?.error?.code || (data ? 'http_error' : 'server_unavailable'),
      retryable: res.status === 429 || res.status >= 500,
    });
  }
  return data;
}

export const api = {
  /** Who is signed in; 401 when the token is missing, invalid or expired. */
  session: () => request('/api/auth/session'),
  status: () => request('/api/status'),
  account: () => request('/api/account'),
  verifySingle: (email) => request('/api/verify/single', { method: 'POST', body: { email, source: 'manual' } }),
  createBulkJob: (emails, filename) => request('/api/verify/bulk', { method: 'POST', body: { emails, filename, source: 'csv_import' } }),
  previewBulk: (emails) => request('/api/verify/bulk/preview', { method: 'POST', body: { emails } }),
  bulkStatus: (jobId, signal) => request(`/api/verify/bulk/${encodeURIComponent(jobId)}`, { signal }),
  bulkResults: (jobId) => request(`/api/verify/bulk/${encodeURIComponent(jobId)}/results`),
  resetMock: () => request('/api/mock/reset', { method: 'POST' }),
  providers: () => request('/api/providers'),
  switchProvider: (provider) => request('/api/providers/switch', { method: 'POST', body: { provider } }),
  // Email registry — always through this app's backend; the registry token never reaches the browser.
  registryStats: () => request('/api/registry/stats'),
  registryRecords: (params = {}, signal) => {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v != null)).toString();
    return request(`/api/registry/records${qs ? `?${qs}` : ''}`, { signal });
  },
  registryRecord: (id) => request(`/api/registry/records/${encodeURIComponent(id)}`),
  registryLookup: (emails) => request('/api/registry/lookup', { method: 'POST', body: { emails } }),

  // Verification folders / files
  folders: () => request('/api/verification-folders'),
  folder: (id) => request(`/api/verification-folders/${encodeURIComponent(id)}`),
  createFolder: (body) => request('/api/verification-folders', { method: 'POST', body }),
  /** recursive: also delete the folder's contents (only after the user confirmed what deleteCheck listed). */
  deleteFolder: (id, { recursive = false } = {}) =>
    request(`/api/verification-folders/${encodeURIComponent(id)}${recursive ? '?recursive=true' : ''}`, { method: 'DELETE' }),
  renameFolder: (id, body) => request(`/api/verification-folders/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
  folderDeleteCheck: (id) => request(`/api/verification-folders/${encodeURIComponent(id)}/delete-check`),
  renameFile: (id, fileName) => request(`/api/verification-files/${encodeURIComponent(id)}`, { method: 'PATCH', body: { file_name: fileName } }),
  deleteFile: (id) => request(`/api/verification-files/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // Bulk verification jobs (processed in the background by the server)
  bulkImport: (filename, content) => request('/api/bulk-verification/import', { method: 'POST', body: { filename, content } }),
  setImportColumn: (importId, emailColumn) =>
    request(`/api/bulk-verification/imports/${encodeURIComponent(importId)}`, { method: 'PUT', body: { email_column: emailColumn } }),
  createVerificationJob: (body) => request('/api/bulk-verification/jobs', { method: 'POST', body }),
  verificationJobs: (params = {}, signal) => request(`/api/bulk-verification/jobs${query(params)}`, { signal }),
  verificationJob: (id) => request(`/api/bulk-verification/jobs/${encodeURIComponent(id)}`),
  verificationJobProgress: (id, signal) => request(`/api/bulk-verification/jobs/${encodeURIComponent(id)}/progress`, { signal }),
  verificationBatch: (jobId, batchId, params = {}) =>
    request(`/api/bulk-verification/jobs/${encodeURIComponent(jobId)}/batches/${encodeURIComponent(batchId)}${query(params)}`),
  verificationJobAction: (id, action) => request(`/api/bulk-verification/jobs/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: {} }),
  retryVerificationBatch: (jobId, batchId) =>
    request(`/api/bulk-verification/jobs/${encodeURIComponent(jobId)}/batches/${encodeURIComponent(batchId)}/retry`, { method: 'POST', body: {} }),
  /** Changes only the user-facing label; the job id, job_name, folder and files stay as they are. */
  renameVerificationJob: (id, displayName) =>
    request(`/api/bulk-verification/jobs/${encodeURIComponent(id)}`, { method: 'PATCH', body: { display_name: displayName } }),
  retryRegistrySync: (jobId) => request(`/api/bulk-verification/jobs/${encodeURIComponent(jobId)}/registry-sync/retry`, { method: 'POST', body: {} }),
};

function query(params) {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v != null)).toString();
  return qs ? `?${qs}` : '';
}

/**
 * Download a file from an API endpoint (batch CSV, complete results, folder file). Uses fetch so
 * the same request headers (and any future auth) apply; the server never exposes file paths.
 */
export async function downloadFromApi(path, fallbackName = 'download.csv') {
  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, { headers: { 'x-verifier-mode': preferredMode, ...authHeader() } });
  } catch {
    throw new ApiRequestError('Cannot reach the verifier server. Make sure it is running (npm run dev).', { code: 'network_error', retryable: true });
  }
  if (!res.ok) {
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* not JSON */
    }
    if (res.status === 401) notifyAuthRequired(data?.error?.code || 'unauthenticated');
    throw new ApiRequestError(data?.error?.message || `Download failed (HTTP ${res.status}).`, { status: res.status, code: data?.error?.code || 'http_error' });
  }
  const cd = res.headers.get('content-disposition') || '';
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd);
  const plain = /filename="([^"]+)"/i.exec(cd);
  const name = star ? decodeURIComponent(star[1]) : plain ? plain[1] : fallbackName;
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const downloadPaths = {
  batch: (jobId, batchId) => `/api/bulk-verification/jobs/${encodeURIComponent(jobId)}/batches/${encodeURIComponent(batchId)}/download`,
  job: (jobId) => `/api/bulk-verification/jobs/${encodeURIComponent(jobId)}/download`,
  // Deliverable (valid) records only: one job, or every job whose results are in a folder.
  jobVerified: (jobId) => `/api/bulk-verification/jobs/${encodeURIComponent(jobId)}/download/verified-only`,
  folderVerified: (folderId) => `/api/verification-folders/${encodeURIComponent(folderId)}/download/verified-only`,
  file: (fileId) => `/api/verification-files/${encodeURIComponent(fileId)}/download`,
};
