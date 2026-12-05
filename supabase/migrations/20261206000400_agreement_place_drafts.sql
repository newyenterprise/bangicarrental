-- Agreement drafts that name the places. Since this release a car can be picked up and returned at KLIA or at the
-- renter's address for a delivery fee, so the agreement gains a clause "Tempat pengambilan dan pemulangan" /
-- "Pickup and return" naming the pickup place, the return place and the delivery fees, and saying that the delivery
-- fees are paid online with the rental, go to the host in full, and are refunded in full on any cancellation. Three
-- new placeholders fill it in: {{pickup_place}}, {{return_place}} and {{delivery_fees}}. KLIA and address delivery
-- are offered only once the template in force in both languages has all three (placesAgreementReady).
--
-- One new DRAFT per language at the next free version number. Its title and text are copied from the newest
-- published or draft version of that language (so whatever the owner has written or published is kept), with the
-- clause put in after the rental period (before clause 4, as clause 3A) or, for a text with no clause 4, at the end.
-- Existing rows are left exactly as they are and nothing is put in force here: renters keep signing the template in
-- force until the owner reviews and publishes the new version in Admin > Agreement. The text is a starter for the
-- owner's legal review, not legal advice.
--
-- Skipped for a language that already has a template naming {{pickup_place}}, so running this again adds nothing.
-- The clause is stored without carriage returns and without blank lines at either end, so the stored text is the
-- same whether this file was checked out with LF or CRLF line endings.
insert into public.agreement_templates (locale, version, title, body, status)
select 'ms',
  (select max(version) + 1 from public.agreement_templates where locale = 'ms'),
  newest.title,
  case
    when newest.body ~ E'\n## 4\\. ' then regexp_replace(newest.body, E'\n## 4\\. ', E'\n' || clause.text || E'\n\n## 4. ')
    else newest.body || E'\n\n' || clause.text
  end,
  'draft'
from (
  select title, body from public.agreement_templates
  where locale = 'ms' and status in ('published', 'draft')
  order by version desc
  limit 1
) newest,
(select btrim(replace($ms$
## 3A. Tempat pengambilan dan pemulangan
Tempat ambil: {{pickup_place}}
Tempat pulang: {{return_place}}
Bayaran penghantaran: {{delivery_fees}}
Bayaran penghantaran (ke KLIA atau ke alamat Penyewa) telah dibayar secara dalam talian bersama caj sewa semasa tempahan dan dibayar kepada Pemilik sepenuhnya. Jika tempahan dibatalkan, oleh sesiapa pun dan atas apa jua sebab, bayaran penghantaran dipulangkan sepenuhnya kepada Penyewa.
$ms$, E'\r', ''), E'\n') as text) clause
where not exists (
  select 1 from public.agreement_templates where locale = 'ms' and body like '%{{pickup_place}}%'
);

insert into public.agreement_templates (locale, version, title, body, status)
select 'en',
  (select max(version) + 1 from public.agreement_templates where locale = 'en'),
  newest.title,
  case
    when newest.body ~ E'\n## 4\\. ' then regexp_replace(newest.body, E'\n## 4\\. ', E'\n' || clause.text || E'\n\n## 4. ')
    else newest.body || E'\n\n' || clause.text
  end,
  'draft'
from (
  select title, body from public.agreement_templates
  where locale = 'en' and status in ('published', 'draft')
  order by version desc
  limit 1
) newest,
(select btrim(replace($en$
## 3A. Pickup and return
Pickup place: {{pickup_place}}
Return place: {{return_place}}
Delivery fees: {{delivery_fees}}
The delivery fees (to KLIA or to the Renter's address) were paid online with the rental charge at the time of booking and go to the Owner in full. If the booking is cancelled, by anyone and for any reason, the delivery fees are refunded to the Renter in full.
$en$, E'\r', ''), E'\n') as text) clause
where not exists (
  select 1 from public.agreement_templates where locale = 'en' and body like '%{{pickup_place}}%'
);
