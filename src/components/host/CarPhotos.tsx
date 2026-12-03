import Image from 'next/image';
import { AdminForm } from '@/components/admin/AdminForm';
import { VehiclePhotoUpload } from '@/components/host/VehiclePhotoUpload';
import { removeCarPhotoAction, reorderCarPhotosAction } from '@/app/host/cars/actions';
import { photoUrl } from '@/lib/catalogue';
import { MAX_LISTING_PHOTOS, MIN_LISTING_PHOTOS } from '@/lib/host/rules';
import type { VehiclePhoto } from '@/lib/types';

type L = (ms: string, en: string) => string;

/**
 * A car's photos: the first one is the cover. Used by the host page and the admin page of a car. The buttons
 * are plain forms, so the order and removals are decided on the server.
 */
export function CarPhotos({ vehicleId, photos, editable, L }: { vehicleId: string; photos: VehiclePhoto[]; editable: boolean; L: L }) {
  const ids = photos.map((p) => p.id);
  const moved = (from: number, to: number) => {
    const next = [...ids];
    [next[from], next[to]] = [next[to], next[from]];
    return next.join(',');
  };
  return (
    <div data-testid="car-photos">
      <p className="mb-3 text-sm text-muted">
        {L(
          `Sekurang-kurangnya ${MIN_LISTING_PHOTOS} gambar, sehingga ${MAX_LISTING_PHOTOS}. Gambar pertama ialah gambar utama yang dilihat pengunjung. JPG, PNG atau WebP, sehingga 5 MB setiap satu. Jangan sertakan nombor pendaftaran jika boleh.`,
          `At least ${MIN_LISTING_PHOTOS} photos, up to ${MAX_LISTING_PHOTOS}. The first photo is the cover that visitors see. JPG, PNG or WebP, up to 5 MB each. Avoid showing the number plate where you can.`,
        )}
      </p>
      {photos.length === 0 && <p className="py-2 text-sm text-muted">{L('Belum ada gambar.', 'No photos yet.')}</p>}
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {photos.map((photo, index) => (
          <li key={photo.id} className="rounded-xl border border-line-soft p-2" data-testid="car-photo">
            <Image src={photoUrl(photo.storage_path)} alt="" width={240} height={160} unoptimized className="aspect-[3/2] w-full rounded-lg object-cover" />
            <p className="mt-1 text-xs font-bold">{index === 0 ? L('Gambar utama', 'Cover photo') : `${L('Gambar', 'Photo')} ${index + 1}`}</p>
            {editable && (
              <div className="mt-2 space-y-2">
                <div className="flex gap-2">
                  {index > 0 && (
                    <AdminForm
                      action={reorderCarPhotosAction}
                      hidden={{ vehicle_id: vehicleId, order: moved(index, index - 1), form_id: `photo-earlier-${photo.id}-` }}
                      fields={[]}
                      compact
                      secondary
                      submitLabel={index === 1 ? L('Jadikan utama', 'Make cover') : L('Awal', 'Earlier')}
                    />
                  )}
                  {index < photos.length - 1 && (
                    <AdminForm
                      action={reorderCarPhotosAction}
                      hidden={{ vehicle_id: vehicleId, order: moved(index, index + 1), form_id: `photo-later-${photo.id}-` }}
                      fields={[]}
                      compact
                      secondary
                      submitLabel={L('Lewat', 'Later')}
                    />
                  )}
                </div>
                <AdminForm
                  action={removeCarPhotoAction}
                  hidden={{ vehicle_id: vehicleId, photo_id: photo.id, form_id: `photo-remove-${photo.id}-` }}
                  fields={[]}
                  compact
                  danger
                  submitLabel={L('Buang', 'Remove')}
                  confirm={L('Buang gambar ini?', 'Remove this photo?')}
                />
              </div>
            )}
          </li>
        ))}
      </ul>
      {editable && (
        <div className="mt-3">
          <VehiclePhotoUpload vehicleId={vehicleId} remaining={MAX_LISTING_PHOTOS - photos.length} />
        </div>
      )}
    </div>
  );
}
