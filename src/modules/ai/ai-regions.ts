/**
 * Plan 18: where Spark Coach may be answered.
 *
 * Source: OpenAI, "ChatGPT and OpenAI API supported countries and territories"
 * (https://help.openai.com/en/articles/7947663). One list covers ChatGPT and the API, and anything not on it is
 * unsupported. Re-check it before each release and when OpenAI announces changes; `AI_BLOCKED_COUNTRIES` refuses
 * extra countries without a release, but nothing can add a country that isn't listed here.
 *
 * Not on the list (among others): China mainland (CN), Hong Kong (HK), Macao (MO), Russia (RU), Belarus (BY),
 * Iran (IR), North Korea (KP), Syria (SY), Cuba (CU), Venezuela (VE).
 * Ukraine (UA) is listed "with certain exceptions" (the occupied regions); a country-level lookup can't tell
 * regions apart, so UA stays allowed (documented limitation in docs/decisions.md).
 */
export const SUPPORTED_COUNTRIES_CHECKED_ON = '2026-12-08';

export const SUPPORTED_COUNTRIES: ReadonlySet<string> = new Set(
  (
    'AL AF AX AD AO AG AR AM AW AU AT AZ BS BH BD BB BE BZ BM BJ BT BO BA BW BR BN BG BF BI CV KH CM CA KY CF TD CL ' +
    'CO KM CG CD CR CI HR CY CZ DK DJ DM DO EC EG SV GQ ER EE SZ ET FO FJ FI FR GF PF TF GA GM GE DE GH GR GD GL GT ' +
    'GP GN GW GY HT VA HN HU IS IN ID IQ IE IL IT JM JP JO KZ KE KI KW KG LA LV LB LS LR LY LI LT LU MG MW MY MV ML ' +
    'MT MH MQ MR MU YT MX FM MD MC MN ME MA MZ MM NA NR NP NL NC NZ NI NE NG MK NO OM PK PW PS PA PG PY PE PH PL PT ' +
    'QA RE RO RW BL SH KN LC MF PM VC WS SM ST SA SN RS SC SL SG SK SI SB SO ZA KR SS ES LK SR SE CH SD SJ TW TJ TZ ' +
    'TH TL TG TO TT TN TR TM TV UG UA AE GB US UY UZ VU VN WF YE ZM ZW'
  ).split(' '),
);

/** ISO 3166-1 alpha-3 → alpha-2, for store countries (StoreKit reports alpha-3, Play alpha-2). */
const ALPHA3: Record<string, string> = Object.fromEntries(
  (
    'AFG:AF ALA:AX ALB:AL DZA:DZ ASM:AS AND:AD AGO:AO AIA:AI ATA:AQ ATG:AG ARG:AR ARM:AM ABW:AW AUS:AU AUT:AT ' +
    'AZE:AZ BHS:BS BHR:BH BGD:BD BRB:BB BLR:BY BEL:BE BLZ:BZ BEN:BJ BMU:BM BTN:BT BOL:BO BES:BQ BIH:BA BWA:BW ' +
    'BVT:BV BRA:BR IOT:IO BRN:BN BGR:BG BFA:BF BDI:BI CPV:CV KHM:KH CMR:CM CAN:CA CYM:KY CAF:CF TCD:TD CHL:CL ' +
    'CHN:CN CXR:CX CCK:CC COL:CO COM:KM COG:CG COD:CD COK:CK CRI:CR CIV:CI HRV:HR CUB:CU CUW:CW CYP:CY CZE:CZ ' +
    'DNK:DK DJI:DJ DMA:DM DOM:DO ECU:EC EGY:EG SLV:SV GNQ:GQ ERI:ER EST:EE SWZ:SZ ETH:ET FLK:FK FRO:FO FJI:FJ ' +
    'FIN:FI FRA:FR GUF:GF PYF:PF ATF:TF GAB:GA GMB:GM GEO:GE DEU:DE GHA:GH GIB:GI GRC:GR GRL:GL GRD:GD GLP:GP ' +
    'GUM:GU GTM:GT GGY:GG GIN:GN GNB:GW GUY:GY HTI:HT HMD:HM VAT:VA HND:HN HKG:HK HUN:HU ISL:IS IND:IN IDN:ID ' +
    'IRN:IR IRQ:IQ IRL:IE IMN:IM ISR:IL ITA:IT JAM:JM JPN:JP JEY:JE JOR:JO KAZ:KZ KEN:KE KIR:KI PRK:KP KOR:KR ' +
    'KWT:KW KGZ:KG LAO:LA LVA:LV LBN:LB LSO:LS LBR:LR LBY:LY LIE:LI LTU:LT LUX:LU MAC:MO MDG:MG MWI:MW MYS:MY ' +
    'MDV:MV MLI:ML MLT:MT MHL:MH MTQ:MQ MRT:MR MUS:MU MYT:YT MEX:MX FSM:FM MDA:MD MCO:MC MNG:MN MNE:ME MSR:MS ' +
    'MAR:MA MOZ:MZ MMR:MM NAM:NA NRU:NR NPL:NP NLD:NL NCL:NC NZL:NZ NIC:NI NER:NE NGA:NG NIU:NU NFK:NF MKD:MK ' +
    'MNP:MP NOR:NO OMN:OM PAK:PK PLW:PW PSE:PS PAN:PA PNG:PG PRY:PY PER:PE PHL:PH PCN:PN POL:PL PRT:PT PRI:PR ' +
    'QAT:QA REU:RE ROU:RO RUS:RU RWA:RW BLM:BL SHN:SH KNA:KN LCA:LC MAF:MF SPM:PM VCT:VC WSM:WS SMR:SM STP:ST ' +
    'SAU:SA SEN:SN SRB:RS SYC:SC SLE:SL SGP:SG SXM:SX SVK:SK SVN:SI SLB:SB SOM:SO ZAF:ZA SGS:GS SSD:SS ESP:ES ' +
    'LKA:LK SDN:SD SUR:SR SJM:SJ SWE:SE CHE:CH SYR:SY TWN:TW TJK:TJ TZA:TZ THA:TH TLS:TL TGO:TG TKL:TK TON:TO ' +
    'TTO:TT TUN:TN TUR:TR TKM:TM TCA:TC TUV:TV UGA:UG UKR:UA ARE:AE GBR:GB USA:US UMI:UM URY:UY UZB:UZ VUT:VU ' +
    'VEN:VE VNM:VN VGB:VG VIR:VI WLF:WF ESH:EH YEM:YE ZMB:ZM ZWE:ZW XKX:XK'
  )
    .split(' ')
    .map((pair) => pair.split(':') as [string, string]),
);
const ALPHA2 = new Set(Object.values(ALPHA3));

/** An alpha-2 or alpha-3 code as upper-case alpha-2, or null when it isn't a known country code. */
export function normaliseCountry(code: string | null | undefined): string | null {
  const value = code?.trim().toUpperCase();
  if (!value) return null;
  if (value.length === 2) return ALPHA2.has(value) ? value : null;
  if (value.length === 3) return ALPHA3[value] ?? null;
  return null;
}

export type SparkCoachAvailability = 'available' | 'region-unsupported' | 'region-unknown';

/**
 * Both signals must be known and supported. Either one unsupported → unsupported (it outranks unknown);
 * otherwise either one missing → unknown. Countries in `blocked` count as unsupported.
 *
 * `storeCountry: 'optional'` (temporary, 2026-12-11): a missing store country no longer makes it unknown, so the
 * IP country alone decides. A store country that is sent is still checked. Remove once the app reliably sends it.
 */
export function decideRegion(input: {
  ipCountry: string | null;
  storeCountry: string | null;
  blocked?: readonly string[];
  storeCountryRule?: 'required' | 'optional';
}): SparkCoachAvailability {
  const blocked = new Set(input.blocked ?? []);
  const supported = (c: string) => SUPPORTED_COUNTRIES.has(c) && !blocked.has(c);
  const signals = [input.ipCountry, input.storeCountry];
  if (signals.some((c) => c !== null && !supported(c))) return 'region-unsupported';
  if (input.ipCountry === null) return 'region-unknown';
  if (input.storeCountry === null && input.storeCountryRule !== 'optional') return 'region-unknown';
  return 'available';
}
