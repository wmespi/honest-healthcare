import { render, screen, waitFor, within } from '@testing-library/react';
import { useEffect } from 'react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../api';
import App from '../App';
import FindCare from './FindCare';

vi.mock('../api');
// MapLibre needs WebGL, which jsdom doesn't have.
vi.mock('./PriceMap', () => ({ PriceMap: () => null }));

const SILVER = '45334GA0020002';
const PLANS = [
  { plan_id: SILVER, name: 'Anthem Silver Blue Value HMO 4000', carrier: 'Anthem Blue Cross and Blue Shield',
    metal_level: 'Silver', needs_referral: false, deductible: 4000, tier: 'Silver', detail: 'Blue Value HMO' },
  { plan_id: '49046GA0700053', name: 'Anthem Bronze Pathway HMO 6000', carrier: 'Anthem Blue Cross and Blue Shield',
    metal_level: 'Expanded Bronze', needs_referral: true, deductible: 6000, tier: 'Bronze', detail: 'Pathway HMO' },
];
const FAMILIES = [{ family: 'mri', name: 'MRI scans' }, { family: 'mammograms', name: 'Mammograms' }];
const SERVICES = [
  { service_id: 'mri-lower-back', family: 'mri', name: 'Lower-back MRI', keywords: 'lumbar spine', about: 'Magnets and radio waves.',
    could_change: ['Contrast dye'], asks: ['Is this everything?'], preventive_note: null,
    medicare_rate: 180.38, medicare_facility_rate: 243.77 },
  { service_id: 'mammogram-screening', family: 'mammograms', name: 'Screening mammogram', keywords: 'breast', about: 'A low-dose X-ray.',
    could_change: ['Being billed as diagnostic'], asks: ['Will this be billed as a screening?'],
    preventive_note: 'Screening mammograms are usually $0 in network.', medicare_rate: 118.84,
    medicare_facility_rate: null },
];
const MRI = `?service=mri-lower-back&zip=30322&plan=${SILVER}`;

const BILLS = {
  all_in: { label: 'The scan and its reading', billing_class: 'professional' },
  scan: {
    label: 'The scan', billing_class: 'professional', note: 'Missing the cost of the scan',
    explain: 'Medicare records show this group’s doctors reading scans done at hospitals, so the place that does your scan bills for it separately.',
  },
  reading: {
    label: 'Radiologist’s reading', billing_class: 'professional', note: 'Missing the reading',
    explain: 'Your plan’s file lists no rate for the reading here, so ask who will read yours.',
    hospitalExplain: 'Your plan’s file doesn’t show which group reads scans here, so ask the hospital who will read yours.',
  },
  facility: {
    label: 'Hospital facility fee', billing_class: 'institutional', note: 'Missing the hospital’s fee',
    explain: 'Hospitals bill their own fee for the scan, and your plan’s file doesn’t list it here. Nothing on file confirms the hospital itself is in your network.',
  },
};

// A part as the API sends it: the bill's own text, only on a part with no rate.
const part = (name, max, source = 'plan', hospital = false) => {
  const bill = BILLS[name];
  return {
    part: name, label: bill.label, billing_class: bill.billing_class, max, source: max === null ? null : source,
    missing_note: max === null ? bill.note : null,
    missing_explain: max === null ? (hospital && bill.hospitalExplain) || bill.explain : null,
  };
};

const share = (benefit, label, copay, coinsurance, afterDeductible, parts = ['all_in']) => (
  { benefit, label, copay, coinsurance, after_deductible: afterDeductible, parts });
const IMAGING_SHARE = share('advanced_imaging', 'CT, PET and MRI scans', 300, 50, true);

const provider = (npi, name, score = null) => ({ npi, name, specialty: 'Diagnostic Radiology Physician', score });

function place(id, name, kind, distance, parts, extra = {}) {
  const priced = parts.every((p) => p.max !== null);
  return {
    place_id: id, name, kind, kind_name: kind === 'hospital' ? 'Hospital' : 'Medical practice', address: '1365 CLIFTON RD NE', city: 'ATLANTA', lat: 33.79, lon: -84.32,
    phone: null, stars: null, distance_mi: distance, parts, several_rates: false, billers: [name], providers: [],
    max_rate: priced ? parts.reduce((sum, p) => sum + p.max, 0) : null, cash_price: null, ...extra,
  };
}

const EMORY = place('1174811889', 'THE EMORY CLINIC INC', 'practice', 0.3, [part('all_in', 177.21)], {
  providers: [provider(1417272576, 'ADAM SINGER'), provider(1609226851, 'NINAD SALASTEKAR', 93.2361)],
});
const TRAUB = place('1003000001', 'JEFF A TRAUB, MD, PC', 'practice', 2.7, [part('all_in', 489.04)], {
  several_rates: true,
});
const GRADY = place('110079', 'GRADY MEMORIAL HOSPITAL', 'hospital', 4.2,
  [part('facility', null), part('reading', 67.07)], {
    address: '80 JESSE HILL JR DRIVE SE', phone: '(404) 616-1000', stars: 3,
    billers: ['EMORY MEDICAL CARE FOUNDATION', 'RADIOLOGY ASSOCIATES OF DEKALB PC'],
    providers: [provider(1003201336, 'OMAR KALLAS', 95.4)],
  });

const FEE_ONLY = place('110001', 'HAMILTON MEDICAL CENTER', 'hospital', 3.1,
  [part('facility', 165, 'hospital'), part('reading', null, 'plan', true)], {
    address: '1200 MEMORIAL DRIVE', stars: 4, billers: [], cash_price: 320,
  });

function answer(results, extra = {}) {
  const priced = results.filter((p) => p.max_rate !== null).sort((a, b) => a.max_rate - b.max_rate);
  return {
    service_id: 'mri-lower-back', plan_id: SILVER, origin: { zip: '30322', lat: 33.79, lon: -84.32 },
    radius_mi: 5, sort: 'price', cost_sharing: [IMAGING_SHARE],
    results, wider_radius_mi: null, closest_outside: null,
    cheapest_place_id: priced[0]?.place_id ?? null,
    closest_place_id: [...results].sort((a, b) => a.distance_mi - b.distance_mi)[0]?.place_id ?? null,
    median_max_rate: priced.length ? priced[Math.floor(priced.length / 2)].max_rate : null,
    ...extra,
  };
}

const open = (query = '') => render(
  <MemoryRouter initialEntries={[`/find-care${query}`]}>
    <FindCare />
  </MemoryRouter>,
);
const headline = () => screen.getByRole('heading', { level: 1 }).textContent;
const row = (name) => screen.getByRole('button', { name }).closest('tr');

beforeEach(() => {
  vi.resetAllMocks();
  api.getPlans.mockResolvedValue({ data: PLANS });
  api.getServices.mockResolvedValue({ data: { families: FAMILIES, services: SERVICES } });
  api.getFindCare.mockResolvedValue({ data: answer([EMORY, TRAUB, GRADY]) });
});

describe('find care', () => {
  it('is served at /find-care', async () => {
    window.history.replaceState(null, '', '/find-care');
    render(<App />);
    expect(await screen.findByText(/know the most you could pay/i)).toBeInTheDocument();
  });

  it('goes from a scan, a ZIP code and a plan to the cheapest price on the plan', async () => {
    const user = userEvent.setup();
    open();
    await user.click(await screen.findByLabelText('What care do you need?'));
    await user.click(screen.getByRole('option', { name: /MRI scans/ }));
    await user.click(screen.getByRole('option', { name: 'Lower-back MRI' }));
    await user.type(screen.getByLabelText('What\'s your ZIP code?'), '30322');
    await user.click(screen.getByLabelText('What plan do you have?'));
    await user.click(screen.getByRole('option', { name: /\$4,000 deductible/ }));
    await user.click(screen.getByRole('button', { name: 'See prices' }));
    expect(await screen.findByText(/is the most you’d pay at/)).toBeInTheDocument();
    expect(headline()).toBe('$177.21 is the most you’d pay at The Emory Clinic Inc');
    expect(api.getFindCare).toHaveBeenCalledWith(
      { serviceId: 'mri-lower-back', planId: SILVER, zip: '30322', radiusMi: null, sort: 'price' });
    // Once under the answer on a wide screen, and once under the table on a phone.
    expect(screen.getAllByText(/Your plan has a \$4,000 deductible/)).toHaveLength(2);
  });

  it('asks for the insurance company first, filled in when there is only one', async () => {
    open();
    expect(await screen.findByLabelText('Who\'s your insurance company?')).toHaveValue('Anthem Blue Cross and Blue Shield');
    expect(screen.getByText('We have prices for Anthem Blue Cross and Blue Shield plans so far.')).toBeInTheDocument();
  });

  it('lists the plans by tier and deductible, with what tells them apart', async () => {
    const user = userEvent.setup();
    open();
    await user.click(await screen.findByLabelText('What plan do you have?'));
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(2);
    expect(options[0]).toHaveTextContent('Silver$4,000 deductibleBlue Value HMO');
    expect(options[1]).toHaveTextContent('Bronze$6,000 deductiblePathway HMO');
    await user.click(options[0]);
    expect(screen.getByLabelText('What plan do you have?')).toHaveValue('Silver · $4,000 deductible · Blue Value HMO');
  });

  it('offers only the chosen company\'s plans when there are several companies', async () => {
    const user = userEvent.setup();
    const other = { ...PLANS[1], plan_id: '58081GA0010001', name: 'Ambetter Bronze HMO 7500', carrier: 'Ambetter from Peach State',
      deductible: 7500, detail: 'HMO' };
    api.getPlans.mockResolvedValue({ data: [...PLANS, other] });
    open();
    const company = await screen.findByLabelText('Who\'s your insurance company?');
    expect(company).toHaveValue('');
    expect(screen.getByText('We have prices for Anthem Blue Cross and Blue Shield and Ambetter from Peach State plans so far.'))
      .toBeInTheDocument();
    await user.click(company);
    await user.click(screen.getByRole('option', { name: 'Ambetter from Peach State' }));
    await user.click(screen.getByLabelText('What plan do you have?'));
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.getByRole('option')).toHaveTextContent('$7,500 deductible');
  });

  describe('changing the plan from the results', () => {
    const OTHER = { ...PLANS[1], plan_id: '58081GA0010001', name: 'Ambetter Bronze HMO 7500', carrier: 'Ambetter from Peach State',
      deductible: 7500, detail: 'HMO' };
    const planBox = () => screen.findByLabelText('What plan do you have?');

    beforeEach(() => api.getPlans.mockResolvedValue({ data: [...PLANS, OTHER] }));

    it('lists the plan\'s own company first, with the plan in use marked', async () => {
      const user = userEvent.setup();
      open(MRI);
      await user.click(await planBox());
      const options = screen.getAllByRole('option');
      expect(options).toHaveLength(3);
      expect(options[0]).toHaveTextContent('Change insurance companyAnthem Blue Cross and Blue Shield');
      expect(within(options[1]).getByLabelText('Your plan')).toBeInTheDocument();
      expect(within(options[2]).queryByLabelText('Your plan')).toBeNull();
    });

    it('goes to another company\'s plans, and picking one prices the same search on it', async () => {
      const user = userEvent.setup();
      open(MRI);
      await user.click(await planBox());
      await user.click(screen.getByRole('option', { name: /Change insurance company/ }));
      expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
        'Anthem Blue Cross and Blue Shield2 plans', 'Ambetter from Peach State1 plan']);
      await user.click(screen.getByRole('option', { name: /Ambetter/ }));
      await user.click(screen.getByRole('option', { name: /\$7,500 deductible/ }));
      await waitFor(() => expect(api.getFindCare).toHaveBeenLastCalledWith(
        { serviceId: 'mri-lower-back', planId: OTHER.plan_id, zip: '30322', radiusMi: null, sort: 'price' }));
      expect(await planBox()).toHaveValue('Bronze · $7,500 deductible · HMO');
    });

    it('steps back from the companies with Escape, and forgets one looked at but not picked from', async () => {
      const user = userEvent.setup();
      open(MRI);
      await user.click(await planBox());
      await user.click(screen.getByRole('option', { name: /Change insurance company/ }));
      await user.keyboard('{Escape}');
      expect(screen.getAllByRole('option')).toHaveLength(3);
      await user.click(screen.getByRole('option', { name: /Change insurance company/ }));
      await user.click(screen.getByRole('option', { name: /Ambetter/ }));
      await user.tab();
      await user.click(await planBox());
      expect(screen.getAllByRole('option')[0]).toHaveTextContent('Anthem Blue Cross and Blue Shield');
      expect(api.getFindCare).toHaveBeenCalledTimes(1);
    });

    it('searches every company\'s plans when something is typed, by company too', async () => {
      const user = userEvent.setup();
      open(MRI);
      await user.type(await planBox(), 'ambetter');
      expect(screen.getAllByRole('option')).toHaveLength(1);
      expect(screen.getByRole('option')).toHaveTextContent('$7,500 deductibleHMOAmbetter from Peach State');
    });

    it('starts a new search from the name at the top', async () => {
      const user = userEvent.setup();
      open(MRI);
      await user.click(await screen.findByRole('link', { name: /start a new search/ }));
      expect(await screen.findByText(/know the most you could pay/i)).toBeInTheDocument();
      expect(screen.getByLabelText('What care do you need?')).toHaveValue('');
    });
  });

  it('asks for a five-digit ZIP code and a plan before searching', async () => {
    const user = userEvent.setup();
    open();
    await user.click(await screen.findByLabelText('What care do you need?'));
    await user.click(screen.getByRole('option', { name: /MRI scans/ }));
    await user.click(screen.getByRole('option', { name: 'Lower-back MRI' }));
    await user.type(screen.getByLabelText('What\'s your ZIP code?'), '3032');
    await user.click(screen.getByRole('button', { name: 'See prices' }));
    expect(screen.getByRole('alert')).toHaveTextContent('five-digit ZIP code');
    await user.clear(screen.getByLabelText('What\'s your ZIP code?'));
    await user.type(screen.getByLabelText('What\'s your ZIP code?'), '30322');
    await user.click(screen.getByRole('button', { name: 'See prices' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Pick your plan');
    expect(api.getFindCare).not.toHaveBeenCalled();
  });

  it('opens a place to show what makes up its price, the member\'s share and who does the scan', async () => {
    const user = userEvent.setup();
    open(MRI);
    await user.click(await screen.findByRole('button', { name: 'The Emory Clinic Inc' }));
    expect(screen.getByText('What makes up $177.21')).toBeInTheDocument();
    expect(screen.getByText(/until you’ve met your \$4,000 deductible. After that, you pay a \$300 copay and then 50% of the rest/))
      .toBeInTheDocument();
    expect(screen.getByText('1365 Clifton Rd NE, Atlanta')).toBeInTheDocument();
    expect(screen.getByText('Ninad Salastekar')).toBeInTheDocument();
    expect(screen.getByText('Score 93')).toBeInTheDocument();
    expect(screen.getByText('No score')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Directions/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /\(\d{3}\)/ })).not.toBeInTheDocument();  // a practice has no phone on file
  });

  it('shows what is known at a hospital, who bills there, and no most you\'d pay', async () => {
    const user = userEvent.setup();
    open(MRI);
    expect(within(await screen.findByRole('table')).getByText('Missing the hospital’s fee')).toBeInTheDocument();
    expect(within(row('Grady Memorial Hospital')).getByText('Incomplete')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Grady Memorial Hospital' }));
    expect(screen.getByText('Not on file')).toBeInTheDocument();
    expect(screen.getByText(/Nothing on file confirms the hospital itself is/)).toBeInTheDocument();
    expect(screen.getByText(/Medicare pays hospitals about \$243.77/)).toBeInTheDocument();
    expect(screen.getByText('Emory Medical Care Foundation and Radiology Associates of Dekalb PC bill the doctor’s fee here.'))
      .toBeInTheDocument();
    expect(screen.getByText('Medicare hospital rating: 3 of 5 stars')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /\(404\) 616-1000/ })).toBeInTheDocument();
  });

  it('shows a hospital with its own fee but no reading group: the fee, the reading note, no billers, no guide', async () => {
    const user = userEvent.setup();
    api.getFindCare.mockResolvedValue({ data: answer([FEE_ONLY]) });
    open(MRI);
    expect(await screen.findByText('Missing the reading')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Hamilton Medical Center' }));
    expect(screen.getByText('Hospital facility fee')).toBeInTheDocument();
    expect(screen.getByText('$165')).toBeInTheDocument();
    expect(screen.getByText(/ask the hospital who will read yours/)).toBeInTheDocument();
    expect(screen.queryByText(/the doctor’s fee here/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Medicare pays hospitals about/)).not.toBeInTheDocument();
    expect(screen.queryByText('Who provides this here')).not.toBeInTheDocument();
  });

  it('says a fee comes from the hospital\'s own price list only when it does', async () => {
    const user = userEvent.setup();
    const source = /fee comes from the hospital’s own price list/;
    api.getFindCare.mockResolvedValue({ data: answer([FEE_ONLY]) });
    const own = open(MRI);
    await user.click(await screen.findByRole('button', { name: 'Hamilton Medical Center' }));
    expect(screen.getByText(source)).toBeInTheDocument();
    own.unmount();

    const planFee = place('110001', 'HAMILTON MEDICAL CENTER', 'hospital', 3.1,
      [part('facility', 165), part('reading', null, 'plan', true)], { billers: [] });
    api.getFindCare.mockResolvedValue({ data: answer([planFee]) });
    open(MRI);
    await user.click(await screen.findByRole('button', { name: 'Hamilton Medical Center' }));
    expect(screen.queryByText(source)).not.toBeInTheDocument();
  });

  it('says what a hospital charges without insurance when its price list does', async () => {
    const user = userEvent.setup();
    api.getFindCare.mockResolvedValue({ data: answer([FEE_ONLY]) });
    open(MRI);
    await user.click(await screen.findByRole('button', { name: 'Hamilton Medical Center' }));
    expect(screen.getByText('Without insurance, this hospital’s price list says it charges $320 for this service. The doctor’s fee may be billed separately.'))
      .toBeInTheDocument();
  });

  it('says to ask which rate applies where the plan lists several', async () => {
    const user = userEvent.setup();
    open(MRI);
    await user.click(await screen.findByRole('button', { name: 'Jeff A Traub, MD, PC' }));
    expect(screen.getByText(/more than one rate that could apply here without saying which/)).toBeInTheDocument();
  });

  it('finds a place by a provider who works there', async () => {
    const user = userEvent.setup();
    open(MRI);
    await user.type(await screen.findByLabelText('Find a place or provider'), 'kallas');
    expect(screen.getByText('Omar Kallas works here')).toBeInTheDocument();
    expect(screen.getByText(/1 of 3 places/)).toBeInTheDocument();
  });

  it('asks the API again for a wider radius or another order', async () => {
    const user = userEvent.setup();
    open(MRI);
    await user.click(await screen.findByRole('radio', { name: '25 mi' }));
    await waitFor(() => expect(api.getFindCare).toHaveBeenLastCalledWith(
      { serviceId: 'mri-lower-back', planId: SILVER, zip: '30322', radiusMi: 25, sort: 'price' }));
    await user.click(screen.getByRole('button', { name: 'Distance' }));
    await waitFor(() => expect(api.getFindCare).toHaveBeenLastCalledWith(
      { serviceId: 'mri-lower-back', planId: SILVER, zip: '30322', radiusMi: 25, sort: 'distance' }));
  });

  it('says what one price is for when the service is billed by the unit', async () => {
    const perUnit = [{ ...SERVICES[0], per: '15 minutes' }, SERVICES[1]];
    api.getServices.mockResolvedValue({ data: { families: FAMILIES, services: perUnit } });
    const first = open(MRI);
    expect(await screen.findByText(/is the most you’d pay at/)).toBeInTheDocument();
    expect(headline()).toBe('$177.21 per 15 minutes is the most you’d pay at The Emory Clinic Inc');
    first.unmount();
    api.getFindCare.mockResolvedValue({ data: answer([], {
      closest_outside: { ...EMORY, distance_mi: 34.2 }, wider_radius_mi: 50, closest_place_id: null,
    }) });
    open(`${MRI}&r=5`);
    expect(await screen.findByText(/The closest is The Emory Clinic Inc, 34.2 mi away, where the most you’d pay is \$177.21 per 15 minutes\./))
      .toBeInTheDocument();
  });

  it('offers a wider search when nothing is nearby', async () => {
    const user = userEvent.setup();
    api.getFindCare.mockResolvedValue({ data: answer([], {
      closest_outside: { ...GRADY, distance_mi: 34.2 }, wider_radius_mi: 50, closest_place_id: null,
    }) });
    open(`${MRI}&r=5`);
    expect(await screen.findByText('Nothing within 5 miles')).toBeInTheDocument();
    expect(screen.getByText(/The closest is Grady Memorial Hospital, 34.2 mi away, but its full price isn’t on file/))
      .toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show within 50 miles' }));
    await waitFor(() => expect(api.getFindCare).toHaveBeenLastCalledWith(
      { serviceId: 'mri-lower-back', planId: SILVER, zip: '30322', radiusMi: 50, sort: 'price' }));
  });

  it('says so when the plan has no price for the scan anywhere', async () => {
    api.getFindCare.mockResolvedValue({ data: answer([], { radius_mi: 50, closest_place_id: null }) });
    open(MRI);
    expect(await screen.findByText('No prices for this service on your plan')).toBeInTheDocument();
  });

  it('never names a place with no full price as the answer', async () => {
    api.getFindCare.mockResolvedValue({ data: answer([GRADY], { wider_radius_mi: 10 }) });
    open(MRI);
    expect(await screen.findByText('We can’t say the most you’d pay nearby')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show within 10 miles' })).toBeInTheDocument();
  });

  it('says when it doesn\'t know the ZIP code', async () => {
    api.getFindCare.mockRejectedValue({ response: { status: 404, data: { detail: { code: 'unknown_zip' } } } });
    open(`?service=mri-lower-back&zip=99999&plan=${SILVER}`);
    expect(await screen.findByText('We don’t know the ZIP code 99999')).toBeInTheDocument();
  });

  it('says when a service is usually free as preventive care, with referral advice only when the plan needs one', async () => {
    const user = userEvent.setup();
    api.getFindCare.mockResolvedValue({ data: answer([EMORY], {
      service_id: 'mammogram-screening', cost_sharing: [share('preventive', 'Preventive care', 0, null, false)],
    }) });
    const screening = open(`?service=mammogram-screening&zip=30322&plan=${SILVER}`);
    expect(await screen.findByText('Screening mammograms are usually $0 in network.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /What to know about/ }));
    expect(screen.queryByText(/needs a referral/)).not.toBeInTheDocument();
    screening.unmount();

    open('?service=mammogram-screening&zip=30322&plan=49046GA0700053');
    await user.click(await screen.findByRole('button', { name: /What to know about/ }));
    expect(screen.getByText(/Anthem Bronze Pathway HMO 6000 needs a referral/)).toBeInTheDocument();
  });

  it('says each share of a service billed under two benefits, led by its label', async () => {
    api.getFindCare.mockResolvedValue({ data: answer([EMORY], { cost_sharing: [
      share('primary_care', 'Primary care visit', 30, null, false), share('specialist', 'Specialist visit', 60, null, false),
    ] }) });
    const user = userEvent.setup();
    open(MRI);
    await user.click(await screen.findByRole('button', { name: 'The Emory Clinic Inc' }));
    expect(screen.getByText('Primary care visit:')).toBeInTheDocument();
    expect(screen.getByText('Specialist visit:')).toBeInTheDocument();
    expect(screen.getByText('You pay a $30 copay.')).toBeInTheDocument();
    expect(screen.getByText('You pay a $60 copay.')).toBeInTheDocument();
  });

  describe('the service picker', () => {
    const field = () => screen.findByLabelText('What care do you need?');

    it('lists the families with how many services each has, and goes into one and back', async () => {
      const user = userEvent.setup();
      open();
      await user.click(await field());
      const families = screen.getAllByRole('option');
      expect(families).toHaveLength(2);
      expect(families[0]).toHaveTextContent('MRI scans1 service');
      expect(families[1]).toHaveTextContent('Mammograms1 service');
      await user.click(families[1]);
      const inside = screen.getAllByRole('option');
      expect(inside.map((o) => o.textContent)).toEqual(['Back to all families', 'Screening mammogram']);
      await user.click(inside[0]);
      expect(screen.getAllByRole('option')).toHaveLength(2);
      expect(screen.getByRole('option', { name: /MRI scans/ })).toBeInTheDocument();
    });

    it('picks a service from inside a family', async () => {
      const user = userEvent.setup();
      open();
      await user.click(await field());
      await user.click(screen.getByRole('option', { name: /MRI scans/ }));
      await user.click(screen.getByRole('option', { name: 'Lower-back MRI' }));
      expect(await field()).toHaveValue('Lower-back MRI');
    });

    it('works from the keyboard, and Escape inside a family goes back to the families', async () => {
      const user = userEvent.setup();
      open();
      await user.click(await field());
      await user.keyboard('{ArrowDown}{Enter}');
      expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Back to all families', 'Lower-back MRI']);
      await user.keyboard('{Escape}');
      expect(screen.getAllByRole('option')).toHaveLength(2);
      expect(screen.getByRole('option', { name: /Mammograms/ })).toBeInTheDocument();
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('option')).not.toBeInTheDocument();
    });

    it('searches every service when something is typed, each result naming its family', async () => {
      const user = userEvent.setup();
      open();
      await user.type(await field(), 'breast');
      const [result] = screen.getAllByRole('option');
      expect(screen.getAllByRole('option')).toHaveLength(1);
      expect(result).toHaveTextContent('Screening mammogramMammograms');
    });
  });
});

describe('kind of doctor', () => {
  const VISIT = `?service=office-visit&zip=30322&plan=${SILVER}`;
  const SPECIALTIES = [
    { specialty: 'primary-care', name: 'Primary care', benefit: 'primary_care' },
    { specialty: 'dermatology', name: 'Dermatology', benefit: 'specialist' },
  ];
  const withSpecialties = () => api.getServices.mockResolvedValue({
    data: {
      families: [{ family: 'visits', name: 'Visits', specialties: SPECIALTIES }, ...FAMILIES],
      services: [{ ...SERVICES[0], service_id: 'office-visit', family: 'visits', name: 'Office visit' }, ...SERVICES],
    },
  });
  const lastCall = () => api.getFindCare.mock.calls.at(-1)[0];

  it('shows the picker for a family with specialties, on the first, and says the kind in the headline', async () => {
    withSpecialties();
    open(VISIT);
    const picker = await screen.findByLabelText('What kind of doctor?');
    expect(picker).toHaveValue('primary-care');
    expect(lastCall().specialty).toBe('primary-care');
    expect(await screen.findByText('Cheapest within 5 miles')).toBeInTheDocument();
  });

  it('asks again with the new kind and keeps it in the URL', async () => {
    withSpecialties();
    const user = userEvent.setup();
    const seen = { search: '' };
    const Spy = () => {
      const { search } = useLocation();
      useEffect(() => { seen.search = search; }, [search]);
      return null;
    };
    render(
      <MemoryRouter initialEntries={[`/find-care${VISIT}`]}>
        <FindCare />
        <Spy />
      </MemoryRouter>,
    );
    await user.selectOptions(await screen.findByLabelText('What kind of doctor?'), 'dermatology');
    await waitFor(() => expect(lastCall().specialty).toBe('dermatology'));
    expect(screen.getByLabelText('What kind of doctor?')).toHaveValue('dermatology');
    expect(new URLSearchParams(seen.search).get('specialty')).toBe('dermatology');
  });

  it('restores a kind from the URL and falls back to the first for a bad one', async () => {
    withSpecialties();
    const first = open(`${VISIT}&specialty=dermatology`);
    expect(await screen.findByLabelText('What kind of doctor?')).toHaveValue('dermatology');
    expect(lastCall().specialty).toBe('dermatology');
    first.unmount();
    open(`${VISIT}&specialty=nonsense`);
    expect(await screen.findByLabelText('What kind of doctor?')).toHaveValue('primary-care');
    expect(lastCall().specialty).toBe('primary-care');
  });

  it('shows no picker and sends no specialty for a family without any', async () => {
    withSpecialties();
    open(`${MRI}&specialty=dermatology`);
    await screen.findByText(/is the most you’d pay at/);
    expect(screen.queryByLabelText('What kind of doctor?')).not.toBeInTheDocument();
    expect(lastCall()).not.toHaveProperty('specialty');
    expect(headline()).not.toMatch(/primary care/);
  });
});

describe('also billed separately', () => {
  const ANESTHESIA = { part: 'anesthesia', label: 'Anesthesia', note: 'The facility’s anesthesia group bills this.', low: 153, typical: 180, high: 331 };
  const PATHOLOGY = { part: 'pathology', label: 'Pathology', note: 'Your plan’s file lists no rate for pathology.', low: null, typical: null, high: null };

  it('shows the usual range and the note, and leaves the prices alone', async () => {
    api.getFindCare.mockResolvedValue({ data: answer([EMORY, TRAUB, GRADY], { extra_bills: [ANESTHESIA] }) });
    open(MRI);
    const section = await screen.findByRole('region', { name: 'Also billed separately' });
    expect(section).toHaveTextContent('Anesthesia: usually $180, most between $153 and $331');
    expect(section).toHaveTextContent('The facility’s anesthesia group bills this.');
    expect(section).toHaveTextContent('aren’t in the prices below');
    expect(headline()).toBe('$177.21 is the most you’d pay at The Emory Clinic Inc');
  });

  it('shows only the note when the plan lists no rate', async () => {
    api.getFindCare.mockResolvedValue({ data: answer([EMORY], { extra_bills: [PATHOLOGY] }) });
    open(MRI);
    const section = await screen.findByRole('region', { name: 'Also billed separately' });
    expect(section).toHaveTextContent('Pathology');
    expect(section).toHaveTextContent('lists no rate for pathology');
    expect(section).not.toHaveTextContent('usually');
  });

  it('is absent when there are none', async () => {
    api.getFindCare.mockResolvedValue({ data: answer([EMORY], { extra_bills: [] }) });
    open(MRI);
    await screen.findByText(/is the most you’d pay at/);
    expect(screen.queryByRole('region', { name: 'Also billed separately' })).not.toBeInTheDocument();
  });
});

describe('stays paid by terms', () => {
  const terms = (label, text) => ({ part: 'stay', label, billing_class: 'institutional', max: null, source: 'plan', terms: text, missing_note: null, missing_explain: null });
  const STAY = place('110010', 'EMORY HOSPITAL', 'hospital', 2.0, [terms('Hospital stay', '$2,472 a day')], { address: '1 MAIN ST' });
  const MIXED = place('110011', 'PIEDMONT HOSPITAL', 'hospital', 3.0, [part('reading', 67.07), terms('Hospital stay', '39% of the hospital’s charges')], { address: '2 MAIN ST' });

  it('shows the terms where the amount would be, with no Incomplete', async () => {
    api.getFindCare.mockResolvedValue({ data: answer([EMORY, STAY, MIXED]) });
    open(MRI);
    await screen.findByRole('table');
    expect(within(row('Emory Hospital')).getByText('$2,472 a day')).toBeInTheDocument();
    expect(within(row('Emory Hospital')).queryByText('Incomplete')).not.toBeInTheDocument();
    expect(within(row('Piedmont Hospital')).getByText('$67.07')).toBeInTheDocument();
    expect(within(row('Piedmont Hospital')).getByText(/39% of the hospital’s charges/)).toBeInTheDocument();
  });

  it('shows the empty note and the extra bills when no place has a price', async () => {
    const bill = { part: 'doctor', label: 'The doctor’s fee', note: 'Billed by the surgeon.', low: null, typical: null, high: null };
    api.getFindCare.mockResolvedValue({ data: answer([], { radius_mi: 50, closest_place_id: null, empty_note: 'Your plan’s file lists no stay prices.', extra_bills: [bill] }) });
    open(MRI);
    expect(await screen.findByText('Your plan’s file lists no stay prices.')).toBeInTheDocument();
    expect(screen.queryByText(/Nothing within/)).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Also billed separately' })).toHaveTextContent('The doctor’s fee');
  });
});
