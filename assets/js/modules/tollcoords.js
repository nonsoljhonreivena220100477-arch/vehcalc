// APPROXIMATE plaza positions [lng, lat], used ONLY as a fallback when the plaza name cannot be read from OpenStreetMap / OSRM.
// A detected entry/exit is snapped to the nearest plaza of the same tollway (max SNAP_M) and labelled "estimated" in the UI.
//
// Tollway ids and plaza names below are keyed EXACTLY to toll.js (stations(w) = cols + row names), so every plaza that has a
// fare in toll.js has a coordinate here, and nothing else does. Values are best estimates (+/- 1-3 km), not surveyed.
// Entries in VERIFY are the least certain: check those on a map first.
export const SNAP_M = 3500;

export const COORDS = {
  slex: {                         // SLEX / Skyway / MCX
    'Buendia': [121.0120, 14.5560], 'Magallanes': [121.0190, 14.5420], 'C-5': [121.0440, 14.5130], 'Bicutan': [121.0447, 14.4883],
    'Skyway 3 / Balintawak': [120.9973, 14.6520],   // north end of Skyway Stage 3 (detected from a real route log). Priced in toll.js as SLEX-to-Buendia + SKY3 fare.
    'Sucat': [121.0447, 14.4535], 'Alabang': [121.0428, 14.4210], 'Filinvest': [121.0437, 14.4100], 'MCX': [121.0280, 14.3910],
    'Susana Hts': [121.0472, 14.3946], 'San Pedro': [121.0456, 14.3668], 'Southwoods': [121.0590, 14.3240], 'Carmona': [121.0630, 14.3070],
    'Mamplasan': [121.0750, 14.2870], 'Sta. Rosa': [121.0880, 14.2760], 'Greenfield': [121.1000, 14.2640], 'Cabuyao': [121.1160, 14.2433],
    'Silangan': [121.1325, 14.2190], 'Calamba': [121.1545, 14.2040]
  },
  star: {
    'Calamba': [121.1545, 14.2040], 'Sto. Tomas': [121.1410, 14.1080], 'Tanauan': [121.1500, 14.0850], 'Malvar': [121.1580, 14.0430],
    'Sto. Toribio': [121.1620, 13.9950], 'Lipa': [121.1630, 13.9420], 'Ibaan': [121.1330, 13.8300], 'Batangas': [121.0700, 13.7700]
  },
  calax: {
    'Greenfield / Mamplasan': [121.0750, 14.2870], 'Technopark': [121.0530, 14.2790], 'Laguna Blvd.': [121.0420, 14.2650],
    'Sta. Rosa / Tagaytay': [121.0340, 14.2480], 'Silang East': [121.0100, 14.2330], 'Silang Interchange': [120.9830, 14.2260]
  },
  cavitex: {                      // CAVITEX / C5 Link
    'Kawit': [120.9161, 14.4487], 'Bacoor / Zapote': [120.9490, 14.4510], 'Parañaque / Sucat': [120.9860, 14.4990],
    'Roxas Blvd.': [120.9933, 14.5174], 'Merville': [121.0170, 14.4780], 'Taguig': [121.0560, 14.5100]
  },
  nlex: {                         // NLEX / SCTEX
    'Balintawak': [120.9997, 14.6558], 'Bocaue': [120.9390, 14.7980], 'Balagtas': [120.9120, 14.8320], 'Tabang': [120.8750, 14.8570],
    'Sta. Rita': [120.8600, 14.8900], 'Pulilan': [120.8430, 14.9120], 'San Simon': [120.7523, 14.9862], 'San Fernando': [120.6860, 15.0310],
    'Mexico': [120.6520, 15.0860], 'Angeles': [120.6120, 15.1500], 'Dau': [120.5990, 15.1700], 'Sta. Ines': [120.5550, 15.2180],
    'Tipo / Subic': [120.3050, 14.8250]
  },
  tplex: {
    'La Paz': [120.6000, 15.4300], 'Victoria': [120.6810, 15.5780], 'Gerona': [120.5990, 15.6050], 'Paniqui': [120.5830, 15.6680],
    'Moncada': [120.5740, 15.7370], 'Carmen': [120.6310, 15.8930], 'Urdaneta': [120.5710, 15.9760], 'Binalonan': [120.5920, 16.0510],
    'Pozorrubbio': [120.5400, 16.1090], 'Sison': [120.5130, 16.1750], 'Rosario / Baguio': [120.4870, 16.2330]
  }
};

// Least certain entries ("tollway:plaza"). Verify these first.
export const VERIFY = [
  'slex:Skyway 3 / Balintawak', 'slex:MCX', 'slex:C-5',
  'star:Sto. Toribio', 'star:Ibaan', 'star:Batangas', 'star:Tanauan',
  'calax:Technopark', 'calax:Laguna Blvd.', 'calax:Sta. Rosa / Tagaytay', 'calax:Silang East', 'calax:Silang Interchange',
  'cavitex:Bacoor / Zapote', 'cavitex:Parañaque / Sucat', 'cavitex:Roxas Blvd.', 'cavitex:Merville', 'cavitex:Taguig',
  'nlex:Tabang', 'nlex:Sta. Rita', 'nlex:Pulilan', 'nlex:Mexico', 'nlex:Angeles', 'nlex:Dau', 'nlex:Sta. Ines', 'nlex:Tipo / Subic',
  'tplex:La Paz', 'tplex:Victoria', 'tplex:Gerona', 'tplex:Paniqui', 'tplex:Carmen', 'tplex:Binalonan', 'tplex:Sison', 'tplex:Rosario / Baguio'
];

// NOT used by the engine yet: plazas whose fare tables are not in toll.js. Move them into COORDS (under the matching id and
// exact station name) when you load those tables. Positions marked (detected) come from a real route-detection log.
export const PENDING = {
  skyway3: { 'Quirino': [121.0030, 14.5690], 'Plaza Dilao': [120.9990, 14.5830], 'Nagtahan': [120.9940, 14.5990], 'Quezon Ave': [121.0060, 14.6285], 'Balintawak': [120.9973, 14.6520] /* (detected) */ },
  naiax: { 'NAIA Terminal 3': [121.0190, 14.5190], 'Macapagal': [120.9870, 14.5310] },
  nlexHarborLink: { 'Karuhatan': [120.9890, 14.6860], 'Valenzuela': [120.9830, 14.7030], 'Mindanao Ave': [120.9980, 14.7085],
    'Quirino Hwy': [121.0306, 14.6938] /* (detected) NLEX-C5 Northlink Seg 8.2 Sec 1A */, 'C-3': [120.9830, 14.6480], 'España': [120.9900, 14.6120] },
  nlexOther: { 'Meycauayan': [120.9660, 14.7490], 'Marilao': [120.9560, 14.7650], 'Calumpit': [120.7790, 14.9260], 'Apalit': [120.7620, 14.9450], 'Mabalacat': [120.5740, 15.2060] },
  sctex: { 'Subic': [120.2920, 14.8530], 'Dinalupihan': [120.4620, 14.8600], 'Floridablanca': [120.5100, 14.9880], 'Porac': [120.5370, 15.0780],
    'Clark South': [120.5360, 15.1330], 'Clark North': [120.5170, 15.2130], 'Concepcion': [120.6370, 15.3280], 'Tarlac': [120.5860, 15.4430] },
  sfex: { 'Subic Gate': [120.2730, 14.8350] }
};