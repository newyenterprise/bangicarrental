# Stage 3: drafts for the owner to review

Nothing here is on the live site. Fill in the parts in [square brackets], change anything that does not match how you work, then paste the texts in the places named below. The agreement changes are a starter for your legal review, not legal advice.

## 1. KLIA meeting-point texts

Where: Admin > Settings > Handover places, the four KLIA boxes. Renters see the text of their terminal on their booking page and in the "ready for pickup" email, in their language. All four must be filled before any car can offer KLIA.

**KLIA Terminal 1, Bahasa Melayu**

> Selepas mengambil bagasi dan melepasi kastam, pergi ke Balai Ketibaan, [Aras 3, berhampiran Pintu ___]. Hantar mesej WhatsApp kepada pemilik kereta di nombor dalam halaman tempahan anda sebaik sahaja anda mendarat, dan sekali lagi apabila anda sudah keluar dari kastam. Pemilik akan menunggu di [tempat pertemuan] dan memeriksa kereta bersama anda sebelum menyerahkan kunci. Jika penerbangan anda lewat, kemas kini nombor dan masa penerbangan di halaman tempahan supaya pemilik tahu. [Bayaran letak kereta di KLIA semasa serahan ditanggung oleh: ___]

**KLIA Terminal 1, English**

> After collecting your bags and clearing customs, go to the Arrival Hall, [Level 3, near Door ___]. Send the car's owner a WhatsApp message, at the number on your booking page, as soon as you land and again once you are through customs. The owner will wait at [meeting spot] and check the car with you before handing over the key. If your flight is delayed, update the flight number and time on your booking page so the owner knows. [Parking at KLIA during the handover is paid by: ___]

**KLIA Terminal 2, Bahasa Melayu**

> Selepas mengambil bagasi dan melepasi kastam, pergi ke Balai Ketibaan, [Aras ___, berhampiran ___]. Hantar mesej WhatsApp kepada pemilik kereta di nombor dalam halaman tempahan anda sebaik sahaja anda mendarat, dan sekali lagi apabila anda sudah keluar dari kastam. Pemilik akan menunggu di [tempat pertemuan] dan memeriksa kereta bersama anda sebelum menyerahkan kunci. Jika penerbangan anda lewat, kemas kini nombor dan masa penerbangan di halaman tempahan supaya pemilik tahu. [Bayaran letak kereta di KLIA semasa serahan ditanggung oleh: ___]

**KLIA Terminal 2, English**

> After collecting your bags and clearing customs, go to the Arrival Hall, [Level ___, near ___]. Send the car's owner a WhatsApp message, at the number on your booking page, as soon as you land and again once you are through customs. The owner will wait at [meeting spot] and check the car with you before handing over the key. If your flight is delayed, update the flight number and time on your booking page so the owner knows. [Parking at KLIA during the handover is paid by: ___]

Things to decide before you fill these in:
- The exact spot at each terminal. Use one that a host can reach with the car without long parking, and that a first-time visitor can find from the signs.
- Who pays the KLIA parking during the handover. Hosts set their own KLIA fee (up to RM80 each way), so most owners fold parking into it.
- How long a host waits after a delay before the booking counts as a no-show. Today the app has no special rule for this: the renter's booking page shows the flight, and the usual no-show rules apply.

## 2. Agreement draft v4: changes before publishing

Where: Admin > Agreement, draft v4 in each language. Both languages must be published for KLIA and delivery to be offered.

Draft v4 is v3 plus the new clause 3A. Four places need changing, because some bookings are now paid when a request is accepted, not when the booking is made, and the total now includes the delivery fees. A fifth change adds the international driving permit.

### Clause 3A, last paragraph

English, replace with:

> The delivery fees (to KLIA or to the Renter's address) were paid online with the rental charge and go to the Owner in full. If the booking is cancelled, by anyone and for any reason, the delivery fees are refunded to the Renter in full.

Bahasa Melayu, replace with:

> Bayaran penghantaran (ke KLIA atau ke alamat Penyewa) telah dibayar secara dalam talian bersama caj sewa dan dibayar kepada Pemilik sepenuhnya. Jika tempahan dibatalkan, oleh sesiapa pun dan atas apa jua sebab, bayaran penghantaran dipulangkan sepenuhnya kepada Penyewa.

### Clause 4, last two lines

English, replace with:

> Total paid online (rental, delivery fees, service fee and security deposit): {{total_paid}}
> This total was paid online before the rental began.

Bahasa Melayu, replace with:

> Jumlah dibayar dalam talian (sewa, bayaran penghantaran, yuran perkhidmatan dan deposit keselamatan): {{total_paid}}
> Jumlah ini telah dibayar secara dalam talian sebelum tempoh sewa bermula.

### Clause 5, first sentence

English, replace with:

> A refundable security deposit of {{deposit}} was paid online with the rental charge.

Bahasa Melayu, replace with:

> Deposit keselamatan boleh dipulangkan sebanyak {{deposit}} telah dibayar secara dalam talian bersama caj sewa.

### Clause 6, add a line at the end

English:

> A driver whose licence was issued outside ASEAN must also carry a valid International Driving Permit for the whole rental period, unless the platform has agreed otherwise in writing.

Bahasa Melayu:

> Pemandu yang lesennya dikeluarkan di luar ASEAN juga mesti membawa Permit Memandu Antarabangsa yang sah sepanjang tempoh sewa, kecuali dipersetujui sebaliknya secara bertulis oleh platform.

(The app already asks for the permit and lets an admin waive it with a reason; this line puts the same rule in the contract. Ask your lawyer whether "unless agreed otherwise in writing" should name the admin's waiver.)

### For your lawyer

- Clause 3A says delivery fees are always refunded on cancellation, including when the host has already driven to KLIA and the renter does not turn up. That is the rule the app applies today; change it only together with the app.
- Clause 1 says the platform is not a party to the agreement. Check that this still holds now that the platform collects the delivery fees and pays them to the host.

## 3. Running `host_money_restrict.sql`

This one-off script stops a booking or a host with money records (earnings, payouts) from being removed. It changes no rows. Do it before community bookings are opened.

1. Supabase dashboard > your project > SQL editor > New query.
2. Run this and keep the result:
   `select conname, confdeltype from pg_constraint where conrelid in ('host_ledger'::regclass,'host_payouts'::regclass) and contype='f' order by 1;`
   Today it shows `c` for `host_ledger_booking_id_fkey`, `host_ledger_host_id_fkey` and `host_payouts_host_id_fkey`, and `a` for the other three.
3. Open a new query, paste the whole of `supabase/manual/host_money_restrict.sql`, and run it.
4. Run the query from step 2 again. The three keys must now show `r`; the other three must still show `a`.
5. Tell me when it is done and I will check it as well.
