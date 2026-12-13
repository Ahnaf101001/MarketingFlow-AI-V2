// Product categories: what a shop SELLS, grouped for the Products page (#inventory) and the bulk importer.
// Kept apart from the business-onboarding taxonomy (src/data/taxonomy.js, FR-ONB-03: what kind of business a
// workspace is, with its own 20 categories / 502 entries and field templates). Nothing here changes a workspace's
// copied templates (FR-ONB-04).
//
//   main     = one of the 20 top-level categories below (Product.mainCategory)
//   subs     = suggested subcategories (Product.subCategory). A sheet's own group name ("Sheer Support Stockings",
//              "BLOOD GLUCOSE MONITOR & TEST STRIP") is kept as the subcategory unless the main category has a fixed list.
//   facets   = extra filters shown only inside that category: format (Books & Media), platform (Gaming),
//              audience (Fashion & Apparel). Formats and platforms are filters, never separate category trees.
//   fixedSubs = true: the subcategory is always one of "subs" (Books & Media, Gaming)
//
// RULES (bottom of the file) are checked in order; the first match wins. More specific rules come first:
// library supplies before books, gaming gear before general electronics, kitchen / luggage scales before body scales.

const CATEGORIES = [
  { key: "electronics", name: "Electronics & Tech", icon: "💻", subs: ["Mobile Phones & Tablets", "Laptops & Computers", "Computer Accessories", "Audio & Headphones", "TV & Video", "Cameras & Photography", "Smart Home & Wearables", "Chargers, Cables & Power", "Networking", "Components & Storage"] },
  { key: "fashion", name: "Fashion & Apparel", icon: "👗", facets: ["audience"], subs: ["Abayas & Borkas", "Hijabs & Scarves", "Sarees", "Three Piece & Salwar Kameez", "Panjabi & Kurta", "Shirts & T-Shirts", "Trousers & Jeans", "Dresses & Frocks", "Winter Wear", "Ethnic & Festive", "Combos & Sets", "Footwear", "Bags & Wallets", "Innerwear & Sleepwear", "Fashion Accessories"] },
  { key: "home", name: "Home, Furniture & Living", icon: "🛋️", subs: ["Furniture", "Bedding & Linen", "Home Decor", "Lighting", "Storage & Organisation", "Bath", "Cleaning Supplies", "Garden & Outdoor Living"] },
  { key: "kitchen", name: "Kitchen & Appliances", icon: "🍳", subs: ["Cookware", "Kitchen Tools & Gadgets", "Kitchen Scales", "Small Appliances", "Large Appliances", "Tableware & Drinkware", "Food Storage"] },
  { key: "beauty", name: "Beauty & Personal Care", icon: "💄", subs: ["Skincare", "Makeup", "Hair Care", "Fragrance", "Beauty Devices", "Hair Removal", "Personal Hygiene", "Men's Grooming"] },
  { key: "health", name: "Health & Wellness", icon: "🩺", subs: ["Blood Glucose Monitors & Test Strips", "Blood Pressure Monitors", "Thermometers", "Pulse Oximeters", "Nebulizers", "Oxygen Concentrators", "Stethoscopes", "Diagnostics & ECG Supplies", "Weight & Body Scales", "Medical Gloves", "Bandages & Wound Care", "Face Masks & Respirators", "Compression Stockings & Supports", "Massage & Therapy", "Heating Pads & Heat Lamps", "Mobility & Daily Living", "Medical Accessories", "Vitamins & Supplements", "Medicines"] },
  { key: "groceries", name: "Groceries & Food", icon: "🛒", subs: ["Honey & Spreads", "Rice, Flour & Grains", "Oil & Ghee", "Spices & Masala", "Snacks & Sweets", "Beverages", "Dairy & Eggs", "Fruits & Vegetables", "Meat & Fish", "Dry Fruits & Nuts", "Organic & Health Food"] },
  { key: "baby", name: "Baby & Kids", icon: "🍼", subs: ["Baby Care & Feeding", "Breast Pumps & Nursing", "Diapers & Wipes", "Baby Skincare", "Toys & Games", "Kids' Learning", "Strollers & Gear", "School Supplies"] },
  { key: "sports", name: "Sports & Outdoors", icon: "⚽", subs: ["Fitness & Gym", "Cricket", "Football", "Badminton & Racket Sports", "Cycling", "Camping & Hiking", "Sportswear", "Yoga"] },
  { key: "automotive", name: "Automotive & Hardware", icon: "🔧", subs: ["Car Accessories", "Motorbike Accessories", "Tools & Hardware", "Electrical & Plumbing", "Paint & Supplies", "Tyres & Parts"] },
  { key: "gaming", name: "Gaming", icon: "🎮", facets: ["platform"], fixedSubs: true, subs: ["Consoles & Handhelds", "PC Gaming", "Video Games", "Accessories & Peripherals", "Furniture & Setup", "Gift Cards & Subscriptions"] },
  { key: "books", name: "Books & Media", icon: "📚", facets: ["format"], fixedSubs: true, subs: ["Fiction & Literature", "Non-Fiction", "Academic & Textbooks", "Comics, Manga & Graphic Novels"] },
  { key: "office", name: "Office & Stationery", icon: "🖊️", subs: ["Writing Instruments", "Paper & Notebooks", "Files & Folders", "Desk Accessories", "Printers & Ink", "Library & Archival Supplies", "Office Furniture"] },
  { key: "pets", name: "Pet Supplies", icon: "🐾", subs: ["Pet Food", "Pet Care & Grooming", "Pet Accessories", "Aquarium & Birds"] },
  { key: "jewelry", name: "Jewelry & Watches", icon: "💍", subs: ["Watches", "Necklaces & Pendants", "Earrings", "Rings", "Bracelets & Bangles", "Gold & Silver"] },
  { key: "luggage", name: "Luggage & Travel", icon: "🧳", subs: ["Suitcases & Trolleys", "Backpacks & Travel Bags", "Travel Accessories", "Luggage Scales"] },
  { key: "crafts", name: "Arts, Crafts & Hobbies", icon: "🎨", subs: ["Art Supplies", "Craft & Sewing", "Model Kits & Collectibles", "Party Supplies"] },
  { key: "music", name: "Music & Instruments", icon: "🎸", subs: ["Guitars & Strings", "Keyboards & Pianos", "Drums & Percussion", "Studio & Recording", "Traditional Instruments"] },
  { key: "digital", name: "Digital Products & Software", icon: "💾", subs: ["Software & Licences", "Online Courses", "E-templates & Designs", "Subscriptions & Services"] },
  { key: "b2b", name: "Industrial & Business (B2B)", icon: "🏭", subs: ["Clinical & Lab Supplies", "Packaging", "Janitorial", "Safety Gear", "Bulk Consumables", "Machinery & Equipment"] },
];

// Facet values (stored on the product as format / platform / audience)
const FACETS = {
  format: { label: "Format", values: ["Hardcover", "Paperback", "Ebook", "Audiobook"] },
  platform: { label: "Platform", values: ["PlayStation", "Xbox", "Nintendo", "PC", "Mobile", "Multi-platform"] },
  audience: { label: "For", values: ["Men", "Women", "Kids", "Unisex"] },
};

// Sheet / shop category words that say nothing about the kind of product: the product name decides instead
const GENERIC = /^(general|others?|misc(ellaneous)?|local purchase|uncategori[sz]ed|new|new arrivals?|sale|offer|combo|items?|products?|default|men|mens|man|male|gents?|women|womens|woman|female|ladies|lady|kids?|children|child|boys?|girls?|unisex|all|stock|regular|premium)$/i;

// [main key, subcategory, test]. Tested against the shop's category first, then the product name.
// strong: a product NAME matching this rule wins over the sheet category (a "Book Covers" row under "Books",
// a "Gaming Chair" row under "Furniture"). Only for words that cannot mean anything else.
const R = (main, sub, re, strong = false) => ({ main, sub, re, strong });
const RULES = [
  // Office: library & archival supplies before books (a "book cover" is not a novel)
  R("office", "Library & Archival Supplies", /\b(book ?ends?|book ?covers?|book ?shel(f|ves)|shelving|library (labels?|cards?|supplies)|spine labels?|archival|reading (lights?|lamps?)|book ?marks?|book ?stands?)\b/, true),
  // Gaming (platform-first)
  R("gaming", "Gift Cards & Subscriptions", /\b(psn|playstation (plus|network|store)|xbox (game ?pass|live|gift)|game ?pass|steam (wallet|gift|card)|nintendo (eshop|online)|gift ?cards?.*\b(game|steam|psn|xbox)|(game|gaming) (top.?up|credits?|subscription)|uc top.?up|diamonds? top.?up)\b/, true),
  R("gaming", "Video Games", /\b(video ?games?|(ps[345]|xbox|switch|pc) (game|games|edition|disc)|game (disc|cd|key)|steam key)\b/, true),
  R("gaming", "Consoles & Handhelds", /\b(ps5|ps4|playstation ?[345]?( slim| pro)?( console)?|xbox (series [xs]|one)|nintendo switch|switch (oled|lite)|steam deck|rog ally|legion go|game ?console|handheld (console|gaming))\b/, true),
  R("gaming", "Furniture & Setup", /\bgaming (chairs?|desks?|tables?|room)\b|\b(rgb (strip|light) .*gaming)\b/, true),
  R("gaming", "PC Gaming", /\b(gaming (pc|laptop|monitor|rig)|graphics cards?|gpu|rtx ?\d{3,4}|gtx ?\d{3,4}|radeon rx)\b/, true),
  R("gaming", "Accessories & Peripherals", /\b(joy-?cons?|dualsense|dualshock|gaming (mouse|keyboard|headsets?|headphones?|mouse ?pad|controllers?)|(ps[345]|xbox|switch) controllers?|meta quest|oculus)\b/, true),
  R("gaming", "Accessories & Peripherals", /\b(controllers?|gamepads?|joysticks?|racing wheels?|vr headsets?)\b/),
  // Books & Media
  R("books", "Comics, Manga & Graphic Novels", /\b(manga|manhwa|manhua|comics?|graphic novels?|naruto|one piece|dragon ?ball|bleach|solo leveling|attack on titan|demon slayer|jujutsu kaisen|death note|my hero academia|berserk|chainsaw man|spy ?x ?family|tokyo ghoul|hunter ?x ?hunter|fullmetal alchemist|batman|spider-?man|x-men|marvel|dc comics)\b/),
  R("books", "Academic & Textbooks", /\b(textbooks?|text book|academic|hsc|ssc|admission (guide|test)|university|engineering (math|book)|medical (book|textbook)|ielts|gre|toefl|o ?level|a ?level|guide ?book|question bank|exam prep)\b/),
  R("books", "Non-Fiction", /\b(non-?fiction|biograph(y|ies)|autobiograph(y|ies)|memoirs?|self-?help|history|military strategy|strategy|business book|philosophy|religio(n|us) books?|islamic books?|travelogue|essays?|diary of|true crime|science book|psychology)\b/),
  R("books", "Fiction & Literature", /\b(fiction|novels?|literature|sci-?fi|science fiction|fantasy|dystopian|thrillers?|mystery|romance|horror|poetry|poems?|epic|short stories|classics?|supernatural|upanyas|উপন্যাস|গল্প|কবিতা)\b/),
  R("books", "Fiction & Literature", /\b(books?|paperback|hardcover|hardback|ebook|e-book|audiobook|বই)\b/),
  // Luggage before scales
  R("luggage", "Luggage Scales", /\bluggage scales?\b/),
  R("luggage", "Suitcases & Trolleys", /\b(suitcases?|trolley bags?|luggage)\b/),
  R("luggage", "Backpacks & Travel Bags", /\b(backpacks?|travel bags?|duffel|duffle)\b/),
  R("luggage", "Travel Accessories", /\b(travel (pillow|adapter|kit|organi[sz]er)|passport (cover|holder))\b/),
  // Kitchen before body scales
  R("kitchen", "Kitchen Scales", /\bkitchen scales?\b|কিচেন স্কেল/),
  // Health & Wellness (medical / healthcare items)
  R("health", "Blood Glucose Monitors & Test Strips", /\b(blood glucose|glucometer|glucose (monitor|meter)|test strips?|test stripes?|lancets?|hba1c|cardio ?check|lipid)\b/),
  R("health", "Blood Pressure Monitors", /\b(blood pressure|bp (monitor|machine)|sphygmomanometer)\b|ব্লাড প্রেসার|রক্তচাপ/),
  R("health", "Pulse Oximeters", /\b(pulse oximeters?|oximeters?|spo2)\b|অক্সিমিটার/),
  R("health", "Thermometers", /\b(th[ae]r?mo ?meters?|tharmometers?|infrared thermometer)\b|থার্মোমিটার/),
  R("health", "Nebulizers", /\bnebuli[sz]e?r?s?\b|নেবুলাইজার/),
  R("health", "Oxygen Concentrators", /\b(oxygen (concentrators?|cylinders?)|o2 concentrator)\b/),
  R("health", "Stethoscopes", /\bstethoscopes?\b/),
  R("health", "Diagnostics & ECG Supplies", /\b(ecg|ett|ctg|eeg|electrodes?|ultrasound gel|diagnostic|holter|spirometer)\b/),
  R("health", "Weight & Body Scales", /\b((weight|body|bathroom|personal|baby|medical|profes+ional|digital) (measurement )?scales?|weighing scales?|bmi)\b|ওজন মাপ/),
  R("health", "Medical Gloves", /\b((sterile|non[- ]?sterile|surgical|examination|latex|nitrile|vinyl|vinyle) (hand )?gloves?)\b/),
  R("health", "Bandages & Wound Care", /\b(bandages?|plaster|gauze|wound|dressing(?! tables?)|crepe bandage|cotton roll|micropore|band-?aid)\b/),
  R("health", "Face Masks & Respirators", /\b(face ?masks?|surgical masks?|respirators?|kn ?95|n ?95|ffp[23])\b/),
  R("health", "Compression Stockings & Supports", /\b(stockings?|compression|support (hose|socks?)|varicose|knee support|lumbar support|orthopedic|cervical collar|wrist support|ankle support)\b/),
  R("health", "Massage & Therapy", /\b(massag(e|er)|tens\b|ems\b|therapy|tonic belt|pain relief|physiotherapy)\b/),
  R("health", "Heating Pads & Heat Lamps", /\b(heating pads?|heat(ing)? (lamps?|belt|blanket)|infrared (heat )?lamps?|hot water bag)\b/),
  R("health", "Mobility & Daily Living", /\b(wheel ?chairs?|walkers?|crutch(es)?|walking stick|commode|hospital bed|bed pan|air mattress)\b/),
  R("health", "Vitamins & Supplements", /\b(vitamins?|supplements?|multivitamin|omega ?3|protein powder|whey)\b/),
  R("health", "Medicines", /\b(\d+ ?mg|capsules?|syrup|medicines?|ointment|paracetamol|antibiotics?)\b/),
  R("health", "Medical Accessories", /\b(medical|cannula|catheter|syringe|e\.?t\.? ?tube|iv set|hygrometer|humidity meter|surgical|hospital|clinic|healthcare|health care|first aid)\b/),
  // Industrial & Business (B2B)
  R("b2b", "Clinical & Lab Supplies", /\b(lab(oratory)? (items?|supplies|equipment)|pipet+e?s?( tips?)?|elisa|reagents?|test kits?|extraction kit|filter pap[ae]r|whatman|petri|centrifuge|microscope|culture media|dbs|pcr)\b/),
  R("b2b", "Packaging", /\b(packaging|cartons?|corrugated|bubble wrap|poly ?bags?|shrink wrap|packing tape|courier bags?)\b/),
  R("b2b", "Janitorial", /\b(janitorial|mop|floor cleaner|toilet cleaner|tissue roll|hand towel|garbage bags?|bin liners?)\b/),
  R("b2b", "Safety Gear", /\b(safety (shoes|boots|goggles|helmet|vest|gloves)|hard hat|hi-?vis|ear (plugs|muffs)|fire extinguisher|work gloves)\b/),
  R("b2b", "Machinery & Equipment", /\b(machinery|industrial|generator|compressor|forklift|sewing machine industrial)\b/),
  R("b2b", "Bulk Consumables", /\b(wholesale|bulk (pack|consumables?)|carton of|b2b)\b/),
  // Baby & Kids
  R("baby", "Breast Pumps & Nursing", /\b(breast ?pumps?|nursing|medela|lactation|breast ?milk)\b/),
  R("baby", "Diapers & Wipes", /\b(diapers?|nappies|baby wipes|wet wipes)\b/),
  R("baby", "Baby Skincare", /\bbaby (skin|lotion|oil|cream|soap|shampoo|powder)\b/),
  R("baby", "Baby Care & Feeding", /\b(baby (care|bottles?|feeders?|feeding|items?|products?)|feeding bottles?|pacifiers?|teethers?|sippy)\b/),
  R("baby", "Toys & Games", /\b(toys?|lego|puzzles?|dolls?|board games?|rc car|action figures?)\b/),
  R("baby", "Strollers & Gear", /\b(strollers?|prams?|car seats?|baby carriers?|cribs?|cots?)\b/),
  // Beauty & Personal Care
  R("beauty", "Hair Removal", /\b(hair remov(er|al)|epilators?|wax(ing)?|ipl|shavers?|trimmers?|razors?)\b/),
  R("beauty", "Beauty Devices", /\b(facial (brush|steamer|cleanser device)|callus remover|beauty (device|care)|skin clear|derma|hair (dryer|straightener|curler)|curling iron|(illuminated|lighted|led|cosmetics?|makeup|vanity) mirror)\b/),
  R("beauty", "Skincare", /\b(skin ?care|face ?wash|moisturi[sz]er|serum|sunscreen|toner|face cream|cleanser|lotion|cream)\b/),
  R("beauty", "Makeup", /\b(makeup|make-up|lipsticks?|foundation|mascara|eyeliner|kajal|nail polish|compact powder)\b/),
  R("beauty", "Hair Care", /\b(shampoo|conditioner|hair (oil|mask|serum|care))\b/),
  R("beauty", "Fragrance", /\b(perfumes?|attar|ittar|fragrance|body spray|deodorant|cologne)\b/),
  R("beauty", "Personal Hygiene", /\b(soap|toothpaste|toothbrush|sanitary( pads?| napkins?)?|hand wash|sanitizer|sanitiser)\b/),
  // Groceries & Food
  R("groceries", "Honey & Spreads", /\b(honey|মধু|jam|peanut butter|nutella)\b/),
  R("groceries", "Rice, Flour & Grains", /\b(rice|chal|চাল|atta|flour|ময়দা|lentils?|dal|ডাল|oats)\b/),
  R("groceries", "Oil & Ghee", /\b((?<!(engine|hair|massage|baby|essential|body|motor) )oil|ghee)\b|ঘি|তেল/),
  R("groceries", "Spices & Masala", /\b(spices?|masala|মশলা|turmeric|chili powder|cumin)\b/),
  R("groceries", "Dry Fruits & Nuts", /\b(dates|khejur|খেজুর|almonds?|cashews?|nuts|raisins?|dry fruits?)\b/),
  R("groceries", "Beverages", /\b(tea|coffee|juice|drinks?|beverages?|চা)\b/),
  R("groceries", "Snacks & Sweets", /\b(snacks?|chips|biscuits?|chocolates?|sweets?|mishti|মিষ্টি|pitha)\b/),
  R("groceries", "Organic & Health Food", /\b(organic|chia|flax|black seed|kalojira)\b/),
  // Fashion & Apparel
  R("fashion", "Abayas & Borkas", /\b(abayas?|borkas?|burqas?|borkha|বোরকা|আবায়া|jilbab|khimar|niqab)\b/),
  R("fashion", "Hijabs & Scarves", /\b(hijabs?|scarf|scarves|orna|dupatta|হিজাব)\b/),
  R("fashion", "Sarees", /\b(sarees?|saris?|শাড়ি|jamdani|tangail|katan|benarasi)\b/),
  R("fashion", "Three Piece & Salwar Kameez", /\b(three ?piece|3 ?piece|salwar|kameez|থ্রি পিস|lawn|kurti|kurtis)\b/),
  R("fashion", "Panjabi & Kurta", /\b(panjabi|punjabi|পাঞ্জাবি|kurta|pajama|payjama|sherwani|fatua)\b/),
  R("fashion", "Winter Wear", /\b(hoodies?|sweaters?|jackets?|shawls?|blazers?|cardigans?|winter)\b/),
  R("fashion", "Shirts & T-Shirts", /\b(shirts?|t-?shirts?|tees?|polos?|tops?)\b/),
  R("fashion", "Trousers & Jeans", /\b(jeans|trousers?|pants?|joggers?|shorts|leggings?|palazzo)\b/),
  R("fashion", "Dresses & Frocks", /\b(dress(es)?|frocks?|gowns?|maxi|lehenga)\b/),
  R("fashion", "Footwear", /\b(shoes?|sandals?|slippers?|sneakers?|boots?|heels|loafers?|জুতা)\b/),
  R("fashion", "Bags & Wallets", /\b(handbags?|purses?|wallets?|clutch|tote|ladies bag)\b/),
  R("fashion", "Innerwear & Sleepwear", /\b(innerwear|underwear|bra|briefs?|nightwear|sleepwear|night dress)\b/),
  R("fashion", "Combos & Sets", /\b(family combo|couple set|matching set|combo set)\b/),
  R("fashion", "Fashion Accessories", /\b(caps?|hats?|belts?|sunglasses|ties?|socks)\b/),
  // Jewelry & Watches
  R("jewelry", "Watches", /\b(watch(es)?|smart ?band)\b/),
  R("jewelry", "Necklaces & Pendants", /\b(necklaces?|pendants?|chains?|lockets?)\b/),
  R("jewelry", "Earrings", /\b(earrings?|jhumka|studs?)\b/),
  R("jewelry", "Rings", /\brings?\b/),
  R("jewelry", "Bracelets & Bangles", /\b(bracelets?|bangles?|churi|চুড়ি)\b/),
  R("jewelry", "Gold & Silver", /\b(gold|silver|jewel(le)?ry|ornaments?)\b/),
  // Electronics & Tech
  R("electronics", "Mobile Phones & Tablets", /\b(mobile phones?|smart ?phones?|iphone|samsung galaxy|redmi|xiaomi|realme|oppo|vivo|tablets? pc|ipad|tab \w+)\b/),
  R("electronics", "Laptops & Computers", /\b(laptops?|notebook pc|desktop pc|macbook|computer|all-in-one pc)\b/),
  R("electronics", "Audio & Headphones", /\b(headphones?|earphones?|earbuds?|airpods|speakers?|soundbar|neckband)\b/),
  R("electronics", "Smart Home & Wearables", /\b(smart ?watch|fitness band|activity (sensor|tracker)|smart (plug|bulb|camera|home)|cctv|ip camera)\b/),
  R("electronics", "Cameras & Photography", /\b(cameras?|dslr|lens(es)?|tripods?|gimbal)\b/),
  R("electronics", "TV & Video", /\b(tv|television|projectors?|monitors?)\b/),
  R("electronics", "Chargers, Cables & Power", /\b(chargers?|cables?|power ?banks?|adapters?|ups|batter(y|ies))\b/),
  R("electronics", "Computer Accessories", /\b(mouse|keyboards?|webcam|pen ?drive|usb hub)\b/),
  R("electronics", "Networking", /\b(routers?|wifi|modem|network switch|lan cable)\b/),
  R("electronics", "Components & Storage", /\b(ssd|hdd|hard ?disk|ram|motherboard|processor|memory card|sd card)\b/),
  R("electronics", "Smart Home & Wearables", /\b(electronics?|gadgets?)\b/),
  // Kitchen & Appliances
  R("kitchen", "Small Appliances", /\b(blenders?|mixers?|grinders?|rice cookers?|air fryers?|kettles?|toasters?|microwaves?|induction|juicers?|iron)\b/),
  R("kitchen", "Large Appliances", /\b(fridge|refrigerators?|washing machines?|air conditioners?|\bac\b|freezers?|ovens?|dishwashers?)\b/),
  R("kitchen", "Cookware", /\b(cookware|non-?stick|fry pans?|pans?|pots?|pressure cookers?|kadai|tawa)\b/),
  R("kitchen", "Tableware & Drinkware", /\b(plates?|bowls?|mugs?|cups?|glass(es)?|dinner set|flasks?|water bottles?|tumblers?)\b/),
  R("kitchen", "Food Storage", /\b(lunch box|tiffin|containers?|food storage)\b/),
  R("kitchen", "Kitchen Tools & Gadgets", /\b(kitchen|knives|knife|spatula|peeler|chopper)\b/),
  // Home, Furniture & Living
  R("home", "Furniture", /\b(sofas?|beds?|tables?|chairs?|wardrobes?|almirah|furniture|dressing table|cabinets?)\b/),
  R("home", "Bedding & Linen", /\b(bed ?sheets?|bedsheets?|pillows?|cushions?|blankets?|comforters?|quilts?|kantha|towels?|curtains?)\b/),
  R("home", "Lighting", /\b(lamps?|lights?|bulbs?|led strip|chandeliers?)\b/),
  R("home", "Home Decor", /\b(decor|wall (art|clock)|vases?|showpieces?|frames?|rugs?|carpets?|artificial flowers?)\b/),
  R("home", "Bath", /\b(bath(room)? (mat|set|accessories)|shower)\b/),
  R("home", "Cleaning Supplies", /\b(detergent|cleaner|cleaning|brooms?|dustbins?)\b/),
  R("home", "Garden & Outdoor Living", /\b(garden|plants?|seeds|pots and planters|fertili[sz]er)\b/),
  // Sports & Outdoors
  R("sports", "Fitness & Gym", /\b(dumbbells?|gym|fitness|treadmill|resistance bands?|skipping rope|exercise)\b/),
  R("sports", "Cricket", /\bcricket\b/), R("sports", "Football", /\b(football|soccer)\b/),
  R("sports", "Badminton & Racket Sports", /\b(badminton|shuttlecock|rackets?|tennis|table tennis)\b/),
  R("sports", "Cycling", /\b(bicycles?|cycles?|cycling)\b/),
  R("sports", "Camping & Hiking", /\b(camping|tents?|hiking|sleeping bags?)\b/),
  R("sports", "Yoga", /\byoga\b/), R("sports", "Sportswear", /\b(jersey|sportswear|tracksuit)\b/),
  // Automotive & Hardware
  R("automotive", "Motorbike Accessories", /\b(motor ?bike|motorcycle|helmets?|bike (cover|accessories))\b/),
  R("automotive", "Car Accessories", /\b(car (accessories|charger|perfume|cover|mat|seat cover)|dash ?cam)\b/),
  R("automotive", "Tools & Hardware", /\b(drills?|screwdrivers?|hammers?|wrench|spanner|tool ?kits?|tools?|hardware|nails|screws)\b/),
  R("automotive", "Electrical & Plumbing", /\b(switch(es)? and sockets?|wires?|electrical|plumbing|taps?|pipes?)\b/),
  R("automotive", "Paint & Supplies", /\b(paints?|primer|varnish)\b/),
  R("automotive", "Tyres & Parts", /\b(tyres?|tires?|spare parts?|engine oil)\b/),
  // Office & Stationery
  R("office", "Writing Instruments", /\b(pens?|pencils?|markers?|highlighters?|ball ?point)\b/),
  R("office", "Paper & Notebooks", /\b(notebooks?|diary|diaries|a4 paper|papers?|khata|খাতা)\b/),
  R("office", "Files & Folders", /\b(files?|folders?|binders?)\b/),
  R("office", "Printers & Ink", /\b(printers?|toner|ink cartridges?|ink)\b/),
  R("office", "Desk Accessories", /\b(staplers?|calculators?|desk organi[sz]ers?|stationery|stationary|office supplies)\b/),
  // Pets
  R("pets", "Pet Food", /\b(cat food|dog food|pet food|bird food|fish food)\b/),
  R("pets", "Pet Accessories", /\b(pet|cat|dog|leash|collar for)\b/),
  R("pets", "Aquarium & Birds", /\b(aquarium|fish tank|bird cage)\b/),
  // Arts, crafts, music, digital
  R("crafts", "Art Supplies", /\b(canvas|acrylic|watercolou?r|paint ?brush(es)?|sketch|art supplies)\b/),
  R("crafts", "Craft & Sewing", /\b(craft|sewing|embroidery thread|yarn|wool|beads)\b/),
  R("crafts", "Model Kits & Collectibles", /\b(model kits?|collectibles?|figurines?)\b/),
  R("crafts", "Party Supplies", /\b(balloons?|party|birthday decor)\b/),
  R("music", "Guitars & Strings", /\b(guitars?|ukulele|violin|strings)\b/),
  R("music", "Keyboards & Pianos", /\b(piano|synthesi[sz]er|music keyboard|casio keyboard)\b/),
  R("music", "Drums & Percussion", /\b(drums?|tabla|cajon|percussion)\b/),
  R("music", "Studio & Recording", /\b(microphones?|mic|audio interface|studio monitor)\b/),
  R("music", "Traditional Instruments", /\b(harmonium|dotara|flute|bashi|ektara|sitar)\b/),
  R("digital", "Online Courses", /\b(online course|course|masterclass|tutorial|webinar)\b/),
  R("digital", "Software & Licences", /\b(software|licen[cs]e key|antivirus|windows key|office 365|microsoft 365)\b/),
  R("digital", "E-templates & Designs", /\b(templates?|presets?|fonts?|mockups?|digital download)\b/),
  R("digital", "Subscriptions & Services", /\b(subscription|netflix|spotify|premium account|hosting|domain)\b/),
];

// Facet words
const FORMAT_RULES = [["Audiobook", /\b(audio ?books?|audible)\b/], ["Ebook", /\b(e-?books?|kindle edition|pdf book|epub)\b/], ["Hardcover", /\b(hard ?cover|hardback|hard bound)\b/], ["Paperback", /\b(paper ?back|soft ?cover|paper bound)\b/]];
const PLATFORM_RULES = [["PlayStation", /\b(ps[345]|playstation|psn|dualsense|dualshock)\b/], ["Xbox", /\b(xbox|game ?pass)\b/], ["Nintendo", /\b(nintendo|switch (oled|lite)|joy-?cons?)\b/], ["PC", /\b(pc|steam|windows|gaming (mouse|keyboard|monitor|laptop)|rtx|gtx|radeon|graphics card)\b/], ["Mobile", /\b(mobile|android|ios|pubg|free ?fire|uc top.?up|diamonds? top.?up)\b/]];
const AUDIENCE_RULES = [["Kids", /\b(kids?|children|child|boys?|girls?|baby|toddler|junior)\b/], ["Women", /\b(women|womens|woman|ladies|lady|female|girls'? wear)\b|শাড়ি|বোরকা|হিজাব|\b(saree|abaya|borka|hijab|three piece|kurti|frock)\b/], ["Men", /\b(men|mens|man|gents?|male)\b|পাঞ্জাবি|\bpanjabi\b/], ["Unisex", /\b(unisex|family)\b/]];

module.exports = { CATEGORIES, FACETS, RULES, GENERIC, FORMAT_RULES, PLATFORM_RULES, AUDIENCE_RULES };
