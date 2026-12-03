'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useL } from '@/lib/i18n/client';

const MAX_BYTES = 5 * 1024 * 1024;
const TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const EXTENSIONS = /\.(jpe?g|png|webp)$/i;

type ErrorKey = 'errFileType' | 'errFileSize' | 'errUpload' | 'errPhotoLimit';

/**
 * Adds photos to a car, one after another. The file goes to our own server, which re-checks its size and real
 * type and the number of photos; nothing is sent to storage directly from the browser.
 */
export function VehiclePhotoUpload({ vehicleId, remaining }: { vehicleId: string; remaining: number }) {
  const L = useL();
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<ErrorKey | null>(null);
  const [added, setAdded] = useState(0);

  const messages: Record<ErrorKey, string> = {
    errFileType: L('Jenis fail tidak disokong. Guna JPG, PNG atau WebP.', 'Unsupported file type. Use JPG, PNG or WebP.'),
    errFileSize: L('Gambar terlalu besar. Had ialah 5 MB.', 'The photo is too large. The limit is 5 MB.'),
    errUpload: L('Muat naik gagal. Cuba lagi.', 'Upload failed. Please try again.'),
    errPhotoLimit: L('Sudah ada 10 gambar. Buang satu dahulu.', 'There are already 10 photos. Remove one first.'),
  };

  const send = (file: File) =>
    new Promise<ErrorKey | null>((resolve) => {
      if (!(TYPES.includes(file.type) || (!file.type && EXTENSIONS.test(file.name)))) return resolve('errFileType');
      if (file.size > MAX_BYTES) return resolve('errFileSize');
      const body = new FormData();
      body.append('vehicle_id', vehicleId);
      body.append('file', file);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/host/vehicle-photos');
      xhr.responseType = 'json';
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) setProgress(Math.min(99, Math.round((event.loaded / event.total) * 100)));
      };
      xhr.onerror = () => resolve('errUpload');
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300 && xhr.response?.ok) return resolve(null);
        const code = xhr.response?.error;
        resolve(code === 'errFileType' || code === 'errFileSize' || code === 'errPhotoLimit' ? code : 'errUpload');
      };
      setProgress(0);
      xhr.send(body);
    });

  const onChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (files.length === 0) return;
    setError(null);
    setAdded(0);
    let count = 0;
    for (const file of files) {
      const failure = await send(file);
      if (failure) {
        setError(failure);
        break;
      }
      count += 1;
      setAdded(count);
    }
    setProgress(null);
    if (count > 0) router.refresh();
  };

  const busy = progress !== null;
  return (
    <div data-testid="photo-upload">
      {busy && (
        <div className="mb-2" role="status" aria-live="polite">
          <div className="h-2.5 overflow-hidden rounded-full bg-chip" aria-hidden>
            <div className="h-full rounded-full bg-green transition-[width]" style={{ width: `${progress}%` }} />
          </div>
          <p className="field-hint">{L('Memuat naik', 'Uploading')}… {progress}%</p>
        </div>
      )}
      {error && <p role="alert" className="field-error">{messages[error]}</p>}
      {added > 0 && !busy && !error && <p role="status" className="mb-2 text-sm font-semibold text-live-ink">✓ {L(`${added} gambar dimuat naik`, `${added} photo(s) uploaded`)}</p>}
      <input
        ref={inputRef}
        id="car-photo-file"
        type="file"
        multiple
        className="sr-only"
        accept="image/jpeg,image/png,image/webp"
        aria-label={L('Pilih gambar kereta', 'Choose car photos')}
        disabled={busy || remaining <= 0}
        onChange={onChange}
      />
      <button type="button" className="btn btn-sm" disabled={busy || remaining <= 0} onClick={() => inputRef.current?.click()}>
        {remaining <= 0 ? L('Sudah 10 gambar', 'Already 10 photos') : L('Tambah gambar', 'Add photos')}
      </button>
    </div>
  );
}
