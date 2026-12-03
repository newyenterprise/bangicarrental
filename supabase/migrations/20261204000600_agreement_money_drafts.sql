-- Agreement drafts that describe the online deposit. Since the fees release the renter pays the rental, a
-- service fee and the security deposit online, and the deposit is returned after the car is back, so the
-- wording of the agreement changes in two clauses: clause 4 lists the rental, the service fee and the total
-- paid, and clause 5 says the deposit was paid online with the rental and is returned less any stated
-- deductions. Two new placeholders fill them in: {{service_fee}} and {{total_paid}}.
--
-- One new DRAFT per language at the next free version number, with the body of the draft that names the
-- host (20261203000800) and nothing else changed. Existing rows (the starter draft, the host-naming draft and
-- any published or archived version) are left exactly as they are, and nothing is published here: renters
-- keep signing the published version until the owner reviews and publishes a new one in Admin > Agreement.
-- Until then the published text still says the deposit is paid at pickup. The text is a starter for the
-- owner's legal review, not legal advice.
--
-- Each body is stored without carriage returns and without blank lines at either end, so the stored
-- text is the same whether this file was checked out with LF or CRLF line endings.
insert into public.agreement_templates (locale, version, title, body, status)
select 'ms', coalesce(max(version), 0) + 1, 'Perjanjian Sewa Kenderaan', btrim(replace($ms$
## 1. Pihak-pihak
Perjanjian ini dibuat antara {{host_name}} ("Pemilik") dan {{renter_name}}, No. Pengenalan {{renter_id_number}} ("Penyewa"), bagi tempahan {{booking_reference}}.
{{platform_name}} ialah perkhidmatan yang digunakan untuk membuat tempahan ini. {{platform_name}} bukan pemilik kenderaan dan bukan pihak dalam perjanjian ini.

## 2. Kenderaan
Pemilik menyewakan kenderaan berikut kepada Penyewa: {{vehicle_name}}, No. Pendaftaran {{registration_no}}.

## 3. Tempoh sewa
Ambil: {{pickup_at}}
Pulang: {{return_at}}
Tempoh: {{days}} hari. Setiap tempoh 24 jam atau sebahagian daripadanya dikira sebagai satu hari.

## 4. Caj sewa
Kadar harian: {{daily_rate}}
Jumlah sewa: {{rental_total}}
Yuran perkhidmatan: {{service_fee}}
Jumlah dibayar dalam talian (sewa, yuran perkhidmatan dan deposit keselamatan): {{total_paid}}
Jumlah ini telah dibayar secara dalam talian semasa tempahan.

## 5. Deposit keselamatan
Deposit keselamatan boleh dipulangkan sebanyak {{deposit}} telah dibayar secara dalam talian bersama caj sewa semasa tempahan. Deposit dipulangkan selepas kenderaan dipulangkan, tolak sebarang potongan bagi kerosakan, kekurangan bahan api, kelewatan, saman atau caj lain yang timbul sepanjang tempoh sewa. Setiap potongan akan dinyatakan sebabnya kepada Penyewa.

## 6. Pemandu yang dibenarkan
Hanya pemandu berikut dibenarkan memandu kenderaan: {{drivers}}.
Setiap pemandu mesti memiliki lesen memandu yang sah sepanjang tempoh sewa.

## 7. Penggunaan kenderaan
Penyewa bersetuju untuk:
- menggunakan kenderaan secara berhemah dan mematuhi semua undang-undang jalan raya;
- tidak menggunakan kenderaan untuk tujuan yang menyalahi undang-undang, perlumbaan, menunda, atau membawa penumpang berbayar;
- tidak membawa kenderaan keluar dari Malaysia tanpa kebenaran bertulis Pemilik;
- tidak merokok di dalam kenderaan;
- tidak menyewakan semula atau meminjamkan kenderaan kepada pihak lain.

## 8. Bahan api dan keadaan kenderaan
Kenderaan hendaklah dipulangkan dengan paras bahan api yang sama seperti semasa diambil dan dalam keadaan bersih yang munasabah. Bacaan odometer, paras bahan api dan keadaan kenderaan direkodkan semasa ambil dan pulang.

## 9. Saman dan kesalahan trafik
Penyewa bertanggungjawab ke atas semua saman, kompaun, tol dan caj tempat letak kereta yang timbul sepanjang tempoh sewa.

## 10. Kemalangan, kerosakan dan kehilangan
Penyewa mesti memaklumkan Pemilik dengan segera jika berlaku kemalangan, kerosakan, kecurian atau kehilangan, dan membuat laporan polis dalam tempoh 24 jam. Penyewa bertanggungjawab ke atas kerosakan atau kehilangan yang berpunca daripada kecuaian atau pelanggaran perjanjian ini, setakat yang dibenarkan oleh undang-undang.

## 11. Pemulangan lewat
Pemulangan lewat tanpa persetujuan Pemilik boleh dikenakan caj tambahan berdasarkan kadar harian.

## 12. Pembatalan dan bayaran balik
{{cancellation_terms}}

## 13. Data peribadi
Maklumat dan dokumen pengenalan yang anda berikan sebagai Penyewa digunakan untuk menguruskan sewaan anda di platform ini dan disimpan secara sulit selaras dengan Akta Perlindungan Data Peribadi 2010. Ia boleh digunakan semula untuk sewaan anda yang seterusnya sehingga dipadam mengikut peraturan pengekalan.

## 14. Undang-undang
Perjanjian ini ditadbir oleh undang-undang Malaysia.

## 15. Pengakuan
Dengan menandatangani perjanjian ini, Penyewa mengesahkan bahawa semua maklumat yang diberikan adalah benar dan Penyewa telah membaca, memahami dan bersetuju dengan terma di atas.
$ms$, E'\r', ''), E'\n'), 'draft'
from public.agreement_templates
where locale = 'ms'
-- Skipped when a template for this language already has the total paid (the owner may have written one).
having not coalesce(bool_or(body like '%{{total_paid}}%'), false);

insert into public.agreement_templates (locale, version, title, body, status)
select 'en', coalesce(max(version), 0) + 1, 'Vehicle Rental Agreement', btrim(replace($en$
## 1. Parties
This agreement is made between {{host_name}} (the "Owner") and {{renter_name}}, ID No. {{renter_id_number}} (the "Renter"), for booking {{booking_reference}}.
{{platform_name}} is the service through which this booking was made. {{platform_name}} is not the owner of the vehicle and is not a party to this agreement.

## 2. Vehicle
The Owner rents the following vehicle to the Renter: {{vehicle_name}}, Registration No. {{registration_no}}.

## 3. Rental period
Pickup: {{pickup_at}}
Return: {{return_at}}
Duration: {{days}} day(s). Each 24-hour period, or any part of one, counts as one day.

## 4. Rental charges
Daily rate: {{daily_rate}}
Rental total: {{rental_total}}
Service fee: {{service_fee}}
Total paid online (rental, service fee and security deposit): {{total_paid}}
This total was paid online at the time of booking.

## 5. Security deposit
A refundable security deposit of {{deposit}} was paid online with the rental charge at the time of booking. The deposit is returned after the vehicle has been returned, less any deductions for damage, missing fuel, late return, fines or other charges arising during the rental period. The reason for each deduction will be given to the Renter.

## 6. Authorised drivers
Only the following drivers may drive the vehicle: {{drivers}}.
Each driver must hold a valid driving licence for the whole rental period.

## 7. Use of the vehicle
The Renter agrees to:
- drive with care and obey all road traffic laws;
- not use the vehicle for any unlawful purpose, racing, towing or carrying paying passengers;
- not take the vehicle out of Malaysia without the Owner's written consent;
- not smoke in the vehicle;
- not sub-rent or lend the vehicle to anyone else.

## 8. Fuel and condition
The vehicle must be returned with the same fuel level as at pickup and in a reasonably clean condition. The odometer reading, fuel level and vehicle condition are recorded at pickup and return.

## 9. Fines and traffic offences
The Renter is responsible for all summonses, compounds, tolls and parking charges incurred during the rental period.

## 10. Accidents, damage and loss
The Renter must tell the Owner immediately of any accident, damage, theft or loss, and make a police report within 24 hours. The Renter is responsible for damage or loss caused by negligence or by a breach of this agreement, to the extent permitted by law.

## 11. Late return
Returning the vehicle late without the Owner's agreement may incur additional charges based on the daily rate.

## 12. Cancellation and refunds
{{cancellation_terms}}

## 13. Personal data
The information and identity documents you provide as the Renter are used to manage your rentals on this platform and are kept confidential in line with the Personal Data Protection Act 2010. They may be reused for your later rentals until they are removed under the retention rule.

## 14. Governing law
This agreement is governed by the laws of Malaysia.

## 15. Acknowledgement
By signing this agreement, the Renter confirms that all information provided is true and that the Renter has read, understood and agrees to the terms above.
$en$, E'\r', ''), E'\n'), 'draft'
from public.agreement_templates
where locale = 'en'
-- Skipped when a template for this language already has the total paid (the owner may have written one).
having not coalesce(bool_or(body like '%{{total_paid}}%'), false);
