import { expect, test } from '@playwright/test';
import { businessSerenaId, createCommunityCar, expectNoHorizontalOverflow, klLocal, serviceClient, setLanguage, signIn, testEmail } from './helpers';

const from = klLocal(5, 10);
const to = klLocal(7, 10);
const MISSING_CAR = '00000000-0000-4000-8000-000000000000';

test.describe('public site', () => {
  let carId = '';
  test.beforeAll(async () => {
    carId = await businessSerenaId();
  });

  test('a new visitor sees Bahasa Melayu, and the health check answers', async ({ page, request }) => {
    expect((await request.get('/api/health')).status()).toBe(200);
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('lang', 'ms');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Nak ke mana');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('kali ni?');
    await expect(page.getByText('Balik kampung atau jalan-jalan dengan keluarga?')).toBeVisible();
    await expect(page.getByRole('button', { name: /Semak tarikh/ })).toBeVisible();
    // Every car is picked up in its own host's area: the search names no single place for all of them.
    await expect(page.locator('#search')).toContainText('Tertera pada setiap kereta');
    await expect(page.getByRole('link', { name: 'Tempahan saya' })).toBeVisible();
    await expect(page.getByText(/Admin preview|Pratonton admin|demo/i)).toHaveCount(0);
  });

  test('the Serena is listed as a car with its host and area; Vellfire and Alphard show as coming soon', async ({ page }) => {
    const { data: settings } = await serviceClient().from('app_settings').select('display_name, pickup_area').eq('id', 1).single();
    const hostFirstName = String(settings?.display_name ?? '').split(' ')[0];
    const area = String(settings?.pickup_area ?? '');

    await page.goto('/');
    const serena = page.getByTestId(`car-${carId}`);
    await expect(serena).toContainText('Nissan Serena');
    await expect(serena).toContainText(area);
    await expect(serena).toContainText(`Hos: ${hostFirstName}`);
    await expect(serena).toContainText('RM350');
    await expect(serena.getByRole('link', { name: 'Nissan Serena' })).toHaveAttribute('href', new RegExp(`^/cars/${carId}`));

    for (const slug of ['toyota-vellfire', 'toyota-alphard']) {
      const card = page.getByTestId(`model-${slug}`);
      await expect(card).toContainText('Dalam perancangan');
      await expect(card.getByRole('link')).toHaveCount(0);
      await expect(card.getByRole('button')).toHaveCount(0);
      await expect(card).not.toContainText('RM');
    }
    // A hand-typed booking URL for a car that is not listed gets no quote, form or payment link.
    await page.goto(`/book?car=${MISSING_CAR}&from=${from}&to=${to}`);
    await expect(page.getByText('Kereta ini belum boleh ditempah').first()).toBeVisible();
    await expect(page.locator('form[action]:has(input[name="email"])')).toHaveCount(0);
    await expect(page.getByTestId('pay-now')).toHaveCount(0);

    await page.goto('/');
    await setLanguage(page, 'en');
    await expect(page.getByTestId('model-toyota-alphard')).toContainText('Planned addition');
  });

  test('an old booking link that names a car type goes to the home page', async ({ page }) => {
    await page.goto(`/book?model=nissan-serena&from=${from}&to=${to}`);
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Nak ke mana');
  });

  test('the car page shows the car, its host, area, price and deposit', async ({ page }) => {
    await page.goto(`/cars/${carId}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Nissan Serena');
    await expect(page.getByTestId('car-host')).toContainText('Hos:');
    await expect(page.getByTestId('car-area')).not.toBeEmpty();
    await expect(page.getByTestId('car-rate')).toContainText('RM350');
    // What comes on top of the daily rate is stated up front.
    await expect(page.getByTestId('car-price-extras')).toContainText('+ 5% caj perkhidmatan');
    await expect(page.getByTestId('car-price-extras')).toContainText('deposit RM500 dibayar semasa tempahan dan dipulangkan selepas pemulangan');
    await expect(page.getByRole('link', { name: /Semua kereta/ })).toBeVisible();
    await page.goto(`/cars/${MISSING_CAR}`);
    await expect(page.getByText('Halaman tidak dijumpai')).toBeVisible();
  });

  test('a car page never shows the registration number or street address', async ({ page }) => {
    const community = await createCommunityCar('privacy');
    try {
      const db = serviceClient();
      const { data: unit } = await db.from('vehicles').select('registration_no, address').eq('id', carId).single();
      const secrets: string[] = [community.registration, community.address];
      if (unit?.registration_no) secrets.push(unit.registration_no);
      if (unit?.address) secrets.push(unit.address);
      for (const path of [`/cars/${community.id}`, `/cars/${carId}`, '/', `/book?car=${community.id}&from=${from}&to=${to}`]) {
        await page.goto(path);
        // The text and the HTML source (including attributes and hidden fields).
        const html = await page.content();
        for (const secret of secrets) {
          expect(html, `${path} must not contain "${secret}"`).not.toContain(secret);
        }
      }
    } finally {
      await community.remove();
    }
  });

  test('community cars show as opening soon while community bookings are off', async ({ page }) => {
    const db = serviceClient();
    const { data: before } = await db.from('app_settings').select('community_bookings_enabled').eq('id', 1).single();
    await db.from('app_settings').update({ community_bookings_enabled: false }).eq('id', 1);
    const community = await createCommunityCar('closed');
    try {
      await page.goto('/');
      const card = page.getByTestId(`car-${community.id}`);
      await expect(card).toContainText('Akan dibuka tidak lama lagi');
      await expect(card).toContainText('Komuniti');
      await expect(card).toContainText('Hos: Zainab');
      await expect(card.locator('a[href^="/book"]')).toHaveCount(0);
      // The business's own car is not affected.
      await expect(page.getByTestId(`car-${carId}`)).not.toContainText('Akan dibuka tidak lama lagi');

      await page.goto(`/cars/${community.id}`);
      await expect(page.getByTestId('opening-soon')).toContainText('Akan dibuka tidak lama lagi');
      await expect(page.locator('input[name="from"]')).toHaveCount(0);

      // Typing the booking URL by hand gets no quote and no payment form.
      await page.goto(`/book?car=${community.id}&from=${from}&to=${to}`);
      await expect(page.getByText('Akan dibuka tidak lama lagi').first()).toBeVisible();
      await expect(page.getByTestId('pay-now')).toHaveCount(0);
      await expect(page.locator('#name')).toHaveCount(0);
      await setLanguage(page, 'en');
      await expect(page.getByText('Opening soon').first()).toBeVisible();
    } finally {
      await community.remove();
      await db.from('app_settings').update({ community_bookings_enabled: before?.community_bookings_enabled ?? false }).eq('id', 1);
    }
  });

  test('date search on a car page leads to an itemised quote with the service fee and the refundable deposit', async ({ page }) => {
    await page.goto(`/cars/${carId}`);
    await page.locator('input[name="from"]').fill(from);
    await page.locator('input[name="to"]').fill(to);
    await page.getByRole('button', { name: /Semak tarikh/ }).click();
    await page.waitForURL(/\/book\?car=/);
    await expect(page.getByText('Sewa 2 hari × RM350')).toBeVisible();
    await expect(page.getByTestId('rental')).toHaveText('RM700');
    await expect(page.getByTestId('service-fee')).toHaveText('RM35');
    await expect(page.getByText('Caj perkhidmatan (5%)')).toBeVisible();
    await expect(page.getByTestId('deposit')).toHaveText('RM500');
    await expect(page.getByTestId('pay-now')).toHaveText('RM1,235');
    // The deposit is paid now, not at pickup.
    await expect(page.getByText('Bayar semasa ambil')).toHaveCount(0);
    await expect(page.getByText('Dibayar sekarang bersama sewa dan dipulangkan selepas kereta dipulangkan.')).toBeVisible();
    await expect(page.getByText(/dibundarkan ke hari penuh berikutnya/)).toBeVisible();
    await expect(page.getByText('Pembatalan dan bayaran balik')).toBeVisible();
    // one hour later tips it into a third day
    await page.goto(`/book?car=${carId}&from=${from}&to=${klLocal(7, 11)}`);
    await expect(page.getByTestId('rental')).toHaveText('RM1,050');
    await expect(page.getByTestId('service-fee')).toHaveText('RM52.50');
    await expect(page.getByTestId('pay-now')).toHaveText('RM1,602.50');
    // one day: RM350.00 + RM17.50 + RM500.00 = RM867.50
    await page.goto(`/book?car=${carId}&from=${from}&to=${klLocal(6, 10)}`);
    await expect(page.getByTestId('rental')).toHaveText('RM350');
    await expect(page.getByTestId('service-fee')).toHaveText('RM17.50');
    await expect(page.getByTestId('deposit')).toHaveText('RM500');
    await expect(page.getByTestId('pay-now')).toHaveText('RM867.50');
    await setLanguage(page, 'en');
    await expect(page.getByText('Service fee (5%)')).toBeVisible();
    await expect(page.getByText('Refundable deposit')).toBeVisible();
    await expect(page.getByText('Pay now')).toBeVisible();
  });

  test('searching dates on the home page marks which cars are free', async ({ page }) => {
    await page.goto('/');
    await page.locator('input[name="from"]').fill(from);
    await page.locator('input[name="to"]').fill(to);
    await page.getByRole('button', { name: /Semak tarikh/ }).click();
    await page.waitForURL(/\/\?from=/);
    const serena = page.getByTestId(`car-${carId}`);
    await expect(serena).toContainText('Tersedia untuk tarikh anda');
    await expect(serena.getByRole('link', { name: /Tempah/ })).toHaveAttribute('href', new RegExp(`^/book\\?car=${carId}&from=`));
  });

  const accounts: string[] = [];
  test.afterAll(async () => {
    for (const id of accounts) await serviceClient().auth.admin.deleteUser(id);
  });

  test('paying needs an account; sign-up and sign-in links keep the quote', async ({ page }) => {
    await page.goto(`/book?car=${carId}&from=${from}&to=${to}`);
    await expect(page.getByTestId('pay-now')).toHaveText('RM1,235');
    const box = page.getByTestId('account-required');
    await expect(box).toBeVisible();
    await expect(page.locator('#name')).toHaveCount(0);
    const back = encodeURIComponent(`/book?car=${carId}&from=${from}&to=${to}`);
    await expect(box.getByRole('link', { name: 'Daftar akaun' })).toHaveAttribute('href', `/sign-up?next=${back}`);
    await expect(box.getByRole('link', { name: 'Saya sudah ada akaun' })).toHaveAttribute('href', `/sign-in?next=${back}`);
  });

  test('switching language keeps the page, the dates and the form progress', async ({ page }, testInfo) => {
    const email = testEmail(`lang-${testInfo.project.name}`);
    accounts.push(await signIn(page, email));
    await page.goto(`/book?car=${carId}&from=${from}&to=${to}`);
    await expect(page.getByTestId('account-email')).toHaveText(email);
    await page.locator('#name').fill('Aina Binti Ali');
    await page.locator('#phone').fill('012-345 6789');
    const url = page.url();

    await setLanguage(page, 'en');
    expect(page.url()).toBe(url);
    await expect(page.getByText('Pay now')).toBeVisible();
    await expect(page.getByTestId('pay-now')).toHaveText('RM1,235');
    await expect(page.locator('#name')).toHaveValue('Aina Binti Ali');
    await expect(page.locator('#phone')).toHaveValue('012-345 6789');

    // The choice persists for the next visit, and can be switched back.
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Where to');
    await setLanguage(page, 'ms');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Nak ke mana');
  });

  test('validation messages are translated and nothing is charged without consent', async ({ page }, testInfo) => {
    accounts.push(await signIn(page, testEmail(`valid-${testInfo.project.name}`)));
    await page.goto(`/book?car=${carId}&from=${from}&to=${to}`);
    await page.locator('#name').fill('Aina Binti Ali');
    await page.locator('#phone').fill('12');
    await page.getByRole('button', { name: /Teruskan ke bayaran/ }).click();
    await expect(page.getByText('Masukkan nombor telefon yang sah.')).toBeVisible();
    await expect(page.getByText('Tandakan kotak untuk sahkan')).toBeVisible();
    await expect(page.locator('#name')).toHaveValue('Aina Binti Ali');
    await setLanguage(page, 'en');
    await expect(page.getByText('Enter a valid phone number.')).toBeVisible();
  });

  for (const locale of ['ms', 'en'] as const) {
    test(`no text overflow on public pages (${locale})`, async ({ page }) => {
      await page.goto('/');
      await setLanguage(page, locale);
      await expectNoHorizontalOverflow(page, `home ${locale}`);
      const pages = [
        `/cars/${carId}`,
        `/book?car=${carId}&from=${from}&to=${to}`,
        `/book?car=${carId}`,
        `/book?car=${MISSING_CAR}`,
        '/sign-in',
        '/sign-up',
        '/book/status?b=00000000-0000-4000-8000-000000000000',
      ];
      for (const path of pages) {
        await page.goto(path);
        await expectNoHorizontalOverflow(page, `${path} ${locale}`);
      }
    });
  }
});
