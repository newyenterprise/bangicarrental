'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useL } from '@/lib/i18n/client';

const MAX_BYTES = 10 * 1024 * 1024;
const TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf'];
const EXTENSIONS = /\.(jpe?g|png|webp|heic|heif|pdf)$/i;

type ErrorKey = 'errFileType' | 'errFileSize' | 'errUpload';

/**
 * One host document slot (MyKad, proof of address, or a car paper). On a phone the file picker
 * offers the camera. The file goes to our own server, which re-checks size and real file type;
 * nothing is sent to storage directly from the browser.
 */
export function HostDocumentUpload({
  kind,
  label,
  documentId,
  vehicleId,
  editable = true,
}: {
  kind: 'mykad' | 'address_proof' | 'grant' | 'road_tax' | 'insurance';
  label: string;
  /** The active document of this kind, if one is uploaded. */
  documentId: string | null;
  /** For car papers only. */
  vehicleId?: string;
  editable?: boolean;
}) {
  const L = useL();
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<ErrorKey | null>(null);
  const [justUploaded, setJustUploaded] = useState(false);

  const messages: Record<ErrorKey, string> = {
    errFileType: L('Jenis fail tidak disokong. Guna JPG, PNG, HEIC atau PDF.', 'Unsupported file type. Use JPG, PNG, HEIC or PDF.'),
    errFileSize: L('Fail terlalu besar. Had ialah 10 MB.', 'The file is too large. The limit is 10 MB.'),
    errUpload: L('Muat naik gagal. Cuba lagi.', 'Upload failed. Please try again.'),
  };

  const upload = (file: File) => {
    setError(null);
    setJustUploaded(false);
    // Phones sometimes report an empty type for HEIC, so the extension is accepted too; the server decides for real.
    if (!(TYPES.includes(file.type) || (!file.type && EXTENSIONS.test(file.name)))) return setError('errFileType');
    if (file.size > MAX_BYTES) return setError('errFileSize');

    const body = new FormData();
    body.append('kind', kind);
    if (vehicleId) body.append('vehicle_id', vehicleId);
    body.append('file', file);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/host/documents');
    xhr.responseType = 'json';
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) setProgress(Math.min(99, Math.round((event.loaded / event.total) * 100)));
    };
    xhr.onerror = () => {
      setProgress(null);
      setError('errUpload');
    };
    xhr.onload = () => {
      setProgress(null);
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response?.ok) {
        setJustUploaded(true);
        router.refresh();
      } else {
        const code = xhr.response?.error;
        setError(code === 'errFileType' || code === 'errFileSize' ? code : 'errUpload');
      }
    };
    setProgress(0);
    xhr.send(body);
  };

  const busy = progress !== null;
  const has = !!documentId;
  const inputId = `host-file-${kind}`;

  return (
    <div className="rounded-xl border border-line-soft p-3" data-testid={`doc-${kind}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <strong id={`${inputId}-label`}>{label}</strong>
        <span className={`tag ${has ? 'tag-live' : ''}`}>{has ? L('Dimuat naik', 'Uploaded') : L('Belum', 'To do')}</span>
      </div>

      {busy && (
        <div className="mt-3" role="status" aria-live="polite">
          <div className="h-2.5 overflow-hidden rounded-full bg-chip" aria-hidden>
            <div className="h-full rounded-full bg-green transition-[width]" style={{ width: `${progress}%` }} />
          </div>
          <p className="field-hint">{L('Memuat naik', 'Uploading')}… {progress}%</p>
        </div>
      )}
      {error && <p role="alert" className="field-error">{messages[error]}</p>}
      {justUploaded && !busy && !error && <p role="status" className="mt-2 text-sm font-semibold text-live-ink">✓ {L('Dimuat naik', 'Uploaded')}</p>}

      <div className="mt-3 flex flex-wrap gap-2">
        {editable && (
          <>
            <input
              ref={inputRef}
              id={inputId}
              type="file"
              className="sr-only"
              // No `capture` attribute on purpose: phones then offer both the camera and existing files.
              accept="image/*,application/pdf"
              aria-labelledby={`${inputId}-label`}
              disabled={busy}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) upload(file);
              }}
            />
            <button type="button" className={`btn btn-sm ${has ? 'btn-secondary' : ''}`} disabled={busy} onClick={() => inputRef.current?.click()}>
              {has ? L('Ganti fail', 'Replace file') : L('Ambil gambar atau pilih fail', 'Take a photo or choose a file')}
            </button>
          </>
        )}
        {has && (
          <a href={`/api/host/documents/${documentId}`} target="_blank" rel="noopener noreferrer" className="btn btn-sm btn-secondary">
            {L('Lihat fail', 'View file')}
          </a>
        )}
      </div>
    </div>
  );
}
