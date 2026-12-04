import {
  ArchitecturalParameters,
  ArchAncillaryScheduleRow,
  ArchFlooringBreakdownRow,
  ArchTakeoffSummary,
  DetectedProjectionRibbon,
  DetectedStaircaseCore,
  DetectedSunkSlab,
  ExcludedVoidPolygon,
  FloorFinishType,
  MaterialOrderQuantity,
  OpeningDefinition,
  OpeningScheduleRow,
  RoomDefinition,
} from './types';

export interface ArchAncillaryInput {
  sunkSlabs?: DetectedSunkSlab[];
  projections?: DetectedProjectionRibbon[];
  staircases?: DetectedStaircaseCore[];
  excludedVoids?: ExcludedVoidPolygon[];
}

function calcBlockCountForVolume(
  volumeM3: number,
  blockLenMm: number,
  blockHeightMm: number,
  blockWidthMm: number,
  mortarMm: number,
  wastagePct: number
): { singleBlockVolumeM3: number; blocksRequired: number } {
  const l = (blockLenMm || 600) / 1000 + mortarMm;
  const h = (blockHeightMm || 200) / 1000 + mortarMm;
  const w = Math.max(0.05, blockWidthMm / 1000);
  const singleBlockVolumeM3 = Math.max(1e-5, l * h * w);
  const blocksRequired =
    volumeM3 > 0 ? Math.ceil((volumeM3 / singleBlockVolumeM3) * (1 + wastagePct / 100)) : 0;
  return { singleBlockVolumeM3, blocksRequired };
}

export function calculateArchTakeoff(
  params: ArchitecturalParameters,
  rooms: RoomDefinition[],
  openings: OpeningDefinition[],
  ancillary?: ArchAncillaryInput
): ArchTakeoffSummary {
  const floorHeight = params.floorHeightM || 3.0;
  const beamDepth = Math.max(0, Number(params.beamDepthM) || 0);
  const clearWallHeightM = Math.max(0.5, Math.round((floorHeight - beamDepth) * 1000) / 1000);
  const activeRooms = rooms.filter((r) => r.included !== false);
  const activeOpenings = openings.filter((o) => o.included !== false && (o.count || 0) > 0);

  // Openings deductions & itemized schedule
  let totalOpeningsAreaM2 = 0;
  let doorWidthTotalM = 0;
  let doorsCount = 0;
  let windowsCount = 0;
  let ventilatorsCount = 0;
  let openingsCost = 0;

  const defaultDoorRateM2 = params.doorRatePerM2 ?? 4200;
  const defaultWinRateM2 = params.windowRatePerM2 ?? 3600;
  const defaultSlidingRateM2 = params.slidingDoorRatePerM2 ?? 5200;
  const defaultShutterRateM2 = params.shutterRatePerM2 ?? 3800;

  const openingSchedule: OpeningScheduleRow[] = activeOpenings.map((op) => {
    const w = Number(op.widthM) || 0;
    const h = Number(op.heightM) || 0;
    const count = Number(op.count) || 0;
    const unitArea = Math.round(w * h * 100) / 100;
    const totalArea = Math.round(unitArea * count * 100) / 100;
    if (op.type !== 'opening') {
      totalOpeningsAreaM2 += totalArea;
    }

    if (op.type === 'door' || op.type === 'sliding_door') {
      doorWidthTotalM += w * count;
      doorsCount += count;
    } else if (op.type === 'window') {
      windowsCount += count;
    } else if (op.type === 'ventilator') {
      ventilatorsCount += count;
    }

    const markUpper = String(op.mark || '').toUpperCase();
    const defaultUnitRate =
      op.type === 'opening'
        ? 0
        : markUpper === 'RS'
        ? Math.round(unitArea * defaultShutterRateM2)
        : op.type === 'sliding_door'
        ? Math.round(unitArea * defaultSlidingRateM2)
        : op.type === 'door'
        ? Math.round(unitArea * defaultDoorRateM2)
        : Math.round(unitArea * defaultWinRateM2);
    const unitRate = op.unitRate !== undefined && op.unitRate > 0 ? op.unitRate : defaultUnitRate;
    const amount = Math.round(unitRate * count);
    openingsCost += amount;

    const fallbackMark =
      op.type === 'door'
        ? 'D'
        : op.type === 'sliding_door'
        ? 'SD'
        : op.type === 'window'
        ? 'W'
        : op.type === 'opening'
        ? 'OPEN'
        : 'V';

    const fallbackDesc =
      markUpper === 'RS'
        ? 'Commercial MS rolling shutter'
        : op.type === 'door'
        ? 'Flush / panel door with frame'
        : op.type === 'sliding_door'
        ? 'Glazed sliding balcony door (3-track)'
        : op.type === 'window'
        ? 'Glazed casement / sliding window'
        : op.type === 'opening'
        ? 'Cased plaster opening (no shutter)'
        : 'Louvered ventilator';

    return {
      id: op.id,
      mark: op.mark || fallbackMark,
      type: op.type,
      description: op.description || fallbackDesc,
      sizeLabel: `${w.toFixed(2)}m × ${h.toFixed(2)}m`,
      widthM: w,
      heightM: h,
      unitAreaM2: unitArea,
      count,
      totalAreaM2: totalArea,
      unitRate,
      amount,
    };
  });

  // Derive wall lengths from active rooms only if neither wall length was inferred or specified
  const totalFloorAreaM2 = activeRooms.reduce((acc, r) => acc + (Number(r.areaM2) || 0), 0);
  const totalPerimeterM = activeRooms.reduce((acc, r) => acc + (Number(r.perimeterM) || 0), 0);
  const hasExplicitWalls = (params.extWallLengthM || 0) > 0 || (params.intWallLengthM || 0) > 0;

  const extWallLen = hasExplicitWalls
    ? Math.max(0, params.extWallLengthM || 0)
    : totalFloorAreaM2 > 0
    ? Math.max(8, Math.round(Math.sqrt(totalFloorAreaM2) * 4 * 10) / 10)
    : 0;
  const intWallLen = hasExplicitWalls
    ? Math.max(0, params.intWallLengthM || 0)
    : totalPerimeterM > 0
    ? Math.max(4, Math.round(Math.max(0, totalPerimeterM - extWallLen) * 0.5 * 10) / 10)
    : 0;

  const grossExtWallArea = extWallLen * clearWallHeightM;
  const grossIntWallArea = intWallLen * clearWallHeightM;
  const grossWallAreaM2 = grossExtWallArea + grossIntWallArea;

  // Windows, ventilators & glazed sliders sit on external walls; overflow into internal walls when extWallLen === 0
  const winVentArea = openingSchedule
    .filter((o) => o.type === 'window' || o.type === 'ventilator' || o.type === 'sliding_door')
    .reduce((a, o) => a + o.totalAreaM2, 0);
  const doorArea = openingSchedule
    .filter((o) => o.type === 'door')
    .reduce((a, o) => a + o.totalAreaM2, 0);

  const rawExtDeduct = winVentArea + doorArea * 0.25;
  let extOpeningsArea = Math.min(grossExtWallArea, rawExtDeduct);
  const extOverflow = Math.max(0, rawExtDeduct - extOpeningsArea);
  const rawIntDeduct = doorArea * 0.75 + extOverflow;
  const intOpeningsArea = Math.min(grossIntWallArea, rawIntDeduct);
  const intOverflow = Math.max(0, rawIntDeduct - intOpeningsArea);
  if (intOverflow > 0 && grossExtWallArea > extOpeningsArea) {
    extOpeningsArea = Math.min(grossExtWallArea, extOpeningsArea + intOverflow);
  }

  const netExtWallAreaM2 = Math.max(0, grossExtWallArea - extOpeningsArea);
  const netIntWallAreaM2 = Math.max(0, grossIntWallArea - intOpeningsArea);

  const extWallThick = params.extWallThicknessM || 0.23;
  const intWallThick = params.intWallThicknessM || 0.115;
  const extMasonryVolumeM3 = netExtWallAreaM2 * extWallThick;
  const intMasonryVolumeM3 = netIntWallAreaM2 * intWallThick;

  // Parapet walls calculation (balconies, terraces, railings with lower ~1m height)
  const parapetWallLen =
    params.parapetWallLengthM !== undefined && params.parapetWallLengthM > 0
      ? params.parapetWallLengthM
      : activeRooms.reduce((acc, r) => acc + (Number(r.parapetLengthM) || 0), 0);
  const parapetHeight = params.parapetWallHeightM || 1.0;
  const parapetThick = params.parapetWallThicknessM || 0.115;
  const parapetMasonryVolumeM3 = parapetWallLen * parapetHeight * parapetThick;
  const parapetPlasterAreaM2 = parapetWallLen * parapetHeight * 2;

  const totalMasonryVolumeM3 = extMasonryVolumeM3 + intMasonryVolumeM3 + parapetMasonryVolumeM3;

  // Unit block volume calculation split dynamically by 230mm / 115mm wall thicknesses for AAC
  const mortarM = (params.mortarJointMm || 10) / 1000;
  const wastagePct = params.wastagePct ?? 5;
  const blkLenMm = params.blockLengthMm || 600;
  const blkHgtMm = params.blockHeightMm || 200;
  const extThickMm = Math.round(extWallThick * 1000);
  const intThickMm = Math.round(intWallThick * 1000);
  const nonExtVolM3 = intMasonryVolumeM3 + parapetMasonryVolumeM3;

  let singleBlockVolumeM3 = 0;
  let totalBlocksRequired = 0;
  let extBlocksRequired = 0;
  let intBlocksRequired = 0;

  if (params.blockType === 'aac') {
    const extCalc = calcBlockCountForVolume(
      extMasonryVolumeM3,
      blkLenMm,
      blkHgtMm,
      extThickMm,
      mortarM,
      wastagePct
    );
    const intCalc = calcBlockCountForVolume(
      nonExtVolM3,
      blkLenMm,
      blkHgtMm,
      intThickMm,
      mortarM,
      wastagePct
    );
    extBlocksRequired = extCalc.blocksRequired;
    intBlocksRequired = intCalc.blocksRequired;
    totalBlocksRequired = extBlocksRequired + intBlocksRequired;
    singleBlockVolumeM3 =
      extMasonryVolumeM3 > 0 && nonExtVolM3 === 0
        ? extCalc.singleBlockVolumeM3
        : intCalc.singleBlockVolumeM3;
  } else {
    const blkCalc = calcBlockCountForVolume(
      totalMasonryVolumeM3,
      blkLenMm,
      blkHgtMm,
      params.blockWidthMm || 150,
      mortarM,
      wastagePct
    );
    singleBlockVolumeM3 = blkCalc.singleBlockVolumeM3;
    totalBlocksRequired = blkCalc.blocksRequired;
  }

  // Plastering: outer perimeter 115mm walls in RCC-infill frames get 1 exterior facade face + 1 internal face
  const envLen =
    grossExtWallArea === 0
      ? Math.min(intWallLen, Math.max(0, params.exteriorEnvelopeWallLengthM || 0))
      : 0;
  const grossEnvArea = envLen * clearWallHeightM;
  const netEnvFacadeArea = Math.max(0, grossEnvArea - Math.min(grossEnvArea, winVentArea));
  const envExtPlasterM2 = Math.min(netIntWallAreaM2, netEnvFacadeArea);

  const internalPlasterAreaM2 =
    netIntWallAreaM2 * 2 - envExtPlasterM2 + netExtWallAreaM2 + totalFloorAreaM2;
  const externalPlasterAreaM2 = netExtWallAreaM2 + envExtPlasterM2 + parapetPlasterAreaM2;
  const ceilingPlasterAreaM2 = totalFloorAreaM2;

  // Flooring per finish + Skirting cost
  const totalFlooringAreaM2 = totalFloorAreaM2;
  const totalSkirtingLengthM = Math.max(0, totalPerimeterM - doorWidthTotalM);

  const baseFloorRate = params.flooringRatePerM2 || 750;
  const FINISH_CONFIG: Record<
    FloorFinishType,
    { label: string; ratePerM2: number }
  > = {
    vitrified_tile: {
      label: 'Vitrified tile',
      ratePerM2: params.vitrifiedRatePerM2 ?? baseFloorRate,
    },
    granite: {
      label: 'Granite',
      ratePerM2: params.graniteRatePerM2 ?? 1450,
    },
    marble: {
      label: 'Marble',
      ratePerM2: params.marbleRatePerM2 ?? 1850,
    },
    wooden: {
      label: 'Wooden flooring',
      ratePerM2: params.woodenRatePerM2 ?? 1350,
    },
    concrete: {
      label: 'IPS / Concrete & WP',
      ratePerM2: params.concreteFloorRatePerM2 ?? 420,
    },
  };

  const areaByFinish = new Map<FloorFinishType, number>();
  for (const r of activeRooms) {
    const fin = r.floorFinish || 'vitrified_tile';
    areaByFinish.set(fin, (areaByFinish.get(fin) || 0) + (Number(r.areaM2) || 0));
  }

  const flooringBreakdown: ArchFlooringBreakdownRow[] = [];
  let flooringMaterialCost = 0;
  (Object.keys(FINISH_CONFIG) as FloorFinishType[]).forEach((fin) => {
    const areaM2 = Math.round((areaByFinish.get(fin) || 0) * 100) / 100;
    if (areaM2 <= 0) return;
    const cfg = FINISH_CONFIG[fin];
    const amount = Math.round(areaM2 * cfg.ratePerM2);
    flooringMaterialCost += amount;
    flooringBreakdown.push({
      finish: fin,
      label: cfg.label,
      areaM2,
      ratePerM2: cfg.ratePerM2,
      amount,
    });
  });

  const skirtingRate = params.skirtingRatePerM ?? 180;
  const skirtingCost = Math.round(totalSkirtingLengthM * skirtingRate);
  const flooringCost = flooringMaterialCost + skirtingCost;

  // Toggleable priced ancillary & wet-area schedules
  const ancillarySchedules: ArchAncillaryScheduleRow[] = [];
  const sunkSlabs = ancillary?.sunkSlabs || [];
  const projections = ancillary?.projections || [];
  const staircases = ancillary?.staircases || [];
  const excludedVoids = ancillary?.excludedVoids || [];

  const shaftPlasterArea = excludedVoids.reduce((a, v) => a + (v.shaftPlasterM2 || 0), 0);
  if (excludedVoids.length > 0 && shaftPlasterArea > 0) {
    const lifts = excludedVoids.filter((v) => v.kind === 'lift').length;
    const cutouts = excludedVoids.filter((v) => v.kind === 'cutout').length;
    const voidArea = excludedVoids.reduce((a, v) => a + v.areaM2, 0);
    ancillarySchedules.push({
      id: 'shaft_plaster',
      label: 'Lift shafts & OTS cutout shaft plaster',
      countLabel: `${lifts} lifts · ${cutouts} cutouts`,
      qtyLabel: `${voidArea.toFixed(1)} m² void · ${shaftPlasterArea.toFixed(1)} m² plaster`,
      amount: Math.round(shaftPlasterArea * (params.plasterRatePerM2 || 180)),
      included: params.includeShaftPlaster !== false,
      toggleKey: 'includeShaftPlaster',
    });
  }

  if (sunkSlabs.length > 0) {
    const sunkArea = sunkSlabs.reduce((a, s) => a + s.areaM2, 0);
    const cobaVol = sunkSlabs.reduce((a, s) => a + s.cobaVolumeM3, 0);
    ancillarySchedules.push({
      id: 'sunken_wp',
      label: 'Sunken slabs waterproofing & brick-bat coba',
      countLabel: `${sunkSlabs.length} boxes`,
      qtyLabel: `${sunkArea.toFixed(1)} m² · ${cobaVol.toFixed(2)} m³`,
      amount: Math.round(
        sunkArea * (params.waterproofingRatePerM2 ?? 650) +
          cobaVol * (params.cobaRatePerM3 ?? 4200)
      ),
      included: params.includeSunkenWaterproofing !== false,
      toggleKey: 'includeSunkenWaterproofing',
    });
  }

  if (projections.length > 0) {
    const runM = projections.reduce((a, p) => a + p.lengthM, 0);
    const areaM2 = projections.reduce((a, p) => a + p.areaM2, 0);
    ancillarySchedules.push({
      id: 'chajja',
      label: 'Chajja / sunshade projections & drip-mould',
      countLabel: `${runM.toFixed(1)} m run`,
      qtyLabel: `${areaM2.toFixed(2)} m² slab`,
      amount: Math.round(areaM2 * (params.chajjaRatePerM2 ?? 1850)),
      included: params.includeChajja !== false,
      toggleKey: 'includeChajja',
    });
  }

  if (staircases.length > 0) {
    const risers = staircases.reduce((a, s) => a + s.riserCount, 0);
    const stairArea = staircases.reduce((a, s) => a + s.areaM2, 0);
    const railM = staircases.reduce((a, s) => a + s.railingLengthM, 0);
    ancillarySchedules.push({
      id: 'staircase',
      label: 'Dog-legged staircase finishes & SS handrail',
      countLabel: `${staircases.length} cores · ${risers} risers`,
      qtyLabel: `${stairArea.toFixed(1)} m² · ${railM.toFixed(1)} m rail`,
      amount: Math.round(
        stairArea * (params.graniteRatePerM2 ?? 1450) +
          railM * (params.stairRailingRatePerM ?? 2400)
      ),
      included: params.includeStaircaseFinishes !== false,
      toggleKey: 'includeStaircaseFinishes',
    });
  }

  const toiletRooms = activeRooms.filter((r) => /\b(toilet|bath|w\.?c\.?)\b/i.test(r.name));
  if (toiletRooms.length > 0) {
    const dadoH = params.toiletDadoHeightM ?? 2.1;
    const dadoAreaM2 = toiletRooms.reduce(
      (a, r) => a + Math.max(0, (Number(r.perimeterM) || 0) - 0.75) * dadoH,
      0
    );
    ancillarySchedules.push({
      id: 'toilet_dado',
      label: `Toilet glazed ceramic dado tiles (${dadoH.toFixed(1)}m ht)`,
      countLabel: `${toiletRooms.length} toilets`,
      qtyLabel: `${dadoAreaM2.toFixed(1)} m²`,
      amount: Math.round(dadoAreaM2 * (params.dadoRatePerM2 ?? 850)),
      included: params.includeToiletDado !== false,
      toggleKey: 'includeToiletDado',
    });
  }

  const kitchenRooms = activeRooms.filter((r) => /\bkitchen\b/i.test(r.name));
  if (kitchenRooms.length > 0) {
    const lenPerUnit = params.kitchenCounterLengthPerUnitM ?? 3.0;
    const counterM = kitchenRooms.length * lenPerUnit;
    ancillarySchedules.push({
      id: 'kitchen_counter',
      label: 'Kitchen granite counter & sink platform (0.65m)',
      countLabel: `${kitchenRooms.length} kitchens`,
      qtyLabel: `${counterM.toFixed(1)} m`,
      amount: Math.round(counterM * (params.kitchenCounterRatePerM ?? 5500)),
      included: params.includeKitchenCounter !== false,
      toggleKey: 'includeKitchenCounter',
    });
  }

  const ancillaryCost = ancillarySchedules.reduce((a, s) => a + (s.included ? s.amount : 0), 0);

  // Cost calculation
  const mainMasonryCost =
    (extMasonryVolumeM3 + intMasonryVolumeM3) * (params.masonryRatePerM3 || 4500);
  const parapetMasonryCost =
    parapetMasonryVolumeM3 *
    (params.parapetMasonryRatePerM3 || params.masonryRatePerM3 || 4500);
  const masonryCost = mainMasonryCost + parapetMasonryCost;
  const plasterCost =
    (internalPlasterAreaM2 + externalPlasterAreaM2) * (params.plasterRatePerM2 || 180);
  const paintCost =
    (internalPlasterAreaM2 + externalPlasterAreaM2) * (params.paintRatePerM2 || 140);
  const railingLen = Math.round(Math.max(0, Number(params.railingLengthM) || 0) * 100) / 100;
  const railingRate = params.railingRatePerM ?? 3200;
  const railingCost = Math.round(railingLen * railingRate);
  const totalCost = Math.round(
    masonryCost +
      plasterCost +
      paintCost +
      flooringCost +
      openingsCost +
      railingCost +
      ancillaryCost
  );

  // Commercial Procurement Order Quantities (IS 2250 / CPWD material coefficients)
  const shaftPlasterEnabled = ancillarySchedules.find((s) => s.id === 'shaft_plaster')?.included
    ? shaftPlasterArea
    : 0;
  const totalPlasterM2 = internalPlasterAreaM2 + externalPlasterAreaM2 + shaftPlasterEnabled;
  const cementBagsPerM3Masonry = params.blockType === 'aac' ? 1.15 : 2.45;
  const cementBagsMasonry = totalMasonryVolumeM3 * cementBagsPerM3Masonry;
  const cementBagsPlaster = totalPlasterM2 * 0.145; // 12–18mm 1:5 CM plaster
  const cementBagsFlooring = totalFlooringAreaM2 * 0.08;
  const totalCementBags50Kg = Math.ceil(
    (cementBagsMasonry + cementBagsPlaster + cementBagsFlooring) * 1.03
  );

  const sandM3Masonry = totalMasonryVolumeM3 * (params.blockType === 'aac' ? 0.18 : 0.28);
  const sandM3Plaster = totalPlasterM2 * 0.021;
  const totalSandM3 = sandM3Masonry + sandM3Plaster;
  const totalSandTonnes = Math.ceil(totalSandM3 * 1.6 * 10) / 10; // M-Sand bulk density ~1.6 MT/m3
  const totalSandBrass = Math.round((totalSandM3 / 2.8317) * 100) / 100;

  // Flooring boxes: standard 600×600mm (4 pcs = 1.44 m²/box) with 8% cutting wastage
  const tileBoxesRequired = Math.ceil((totalFlooringAreaM2 * 1.08) / 1.44);
  const tileAdhesiveBags20Kg = Math.ceil(totalFlooringAreaM2 / 4.2);

  // Paint: 2 coats emulsion + 1 coat primer (~6.2 m²/L finished 2-coat coverage)
  const totalPaintLiters = Math.ceil((totalPlasterM2 * 1.05) / 6.2);
  const paintBuckets20L = Math.ceil(totalPaintLiters / 20);
  const puttyBags40Kg = Math.ceil(internalPlasterAreaM2 / 14);

  const masonryPackSize =
    params.blockType === 'aac' ? 60 : params.blockType === 'concrete_block' ? 50 : 2000;
  const formatPackLabel = (blocks: number) =>
    params.blockType === 'clay_brick'
      ? `Lots of 2,000 bricks (${blocks.toLocaleString()} nos)`
      : `Pallets (${masonryPackSize} blocks/pallet · ${blocks.toLocaleString()} nos)`;

  const orderQuantities: MaterialOrderQuantity[] = [];
  if (params.blockType === 'aac' && extMasonryVolumeM3 > 0 && nonExtVolM3 > 0) {
    const extShare = extMasonryVolumeM3 / Math.max(totalMasonryVolumeM3, 1e-6);
    const extOrdCost = Math.round(masonryCost * 0.68 * extShare);
    orderQuantities.push(
      {
        id: 'ord_masonry_ext',
        category: 'masonry',
        item: `AAC Blocks (${blkLenMm}×${blkHgtMm}×${extThickMm}mm)`,
        netQuantity: Math.round(extMasonryVolumeM3 * 100) / 100,
        netUnit: 'm³',
        orderQuantity: Math.ceil(extBlocksRequired / masonryPackSize),
        commercialUnit: formatPackLabel(extBlocksRequired),
        specification: `${extThickMm}mm exterior walls incl. ${wastagePct}% wastage`,
        estimatedCost: extOrdCost,
      },
      {
        id: 'ord_masonry',
        category: 'masonry',
        item: `AAC Blocks (${blkLenMm}×${blkHgtMm}×${intThickMm}mm)`,
        netQuantity: Math.round(nonExtVolM3 * 100) / 100,
        netUnit: 'm³',
        orderQuantity: Math.ceil(intBlocksRequired / masonryPackSize),
        commercialUnit: formatPackLabel(intBlocksRequired),
        specification: `${intThickMm}mm internal & parapet walls incl. ${wastagePct}% wastage`,
        estimatedCost: Math.round(masonryCost * 0.68) - extOrdCost,
      }
    );
  } else {
    const singleThkMm =
      params.blockType === 'aac'
        ? extMasonryVolumeM3 > 0 && nonExtVolM3 === 0
          ? extThickMm
          : intThickMm
        : params.blockWidthMm || 150;
    orderQuantities.push({
      id: 'ord_masonry',
      category: 'masonry',
      item:
        params.blockType === 'aac'
          ? `AAC Blocks (${blkLenMm}×${blkHgtMm}×${singleThkMm}mm)`
          : params.blockType === 'clay_brick'
          ? 'Modular Clay Bricks (Class 7.5)'
          : 'Solid Concrete Blocks',
      netQuantity: Math.round(totalMasonryVolumeM3 * 100) / 100,
      netUnit: 'm³',
      orderQuantity: Math.ceil(totalBlocksRequired / masonryPackSize),
      commercialUnit: formatPackLabel(totalBlocksRequired),
      specification: `Includes ${wastagePct}% breakage allowance`,
      estimatedCost: Math.round(masonryCost * 0.68),
    });
  }

  orderQuantities.push(
    {
      id: 'ord_cement',
      category: 'cement',
      item: 'OPC 43 / PPC Cement (Masonry, Plaster & Bedding)',
      netQuantity: Math.round((cementBagsMasonry + cementBagsPlaster + cementBagsFlooring) * 10) / 10,
      netUnit: 'bags',
      orderQuantity: totalCementBags50Kg,
      commercialUnit: '50 kg Bags',
      specification: 'IS 2250 CM 1:5 mortar & plaster mix',
      estimatedCost: totalCementBags50Kg * 390,
    },
    {
      id: 'ord_sand',
      category: 'sand',
      item: 'Graded M-Sand / Plaster Sand (Zone II)',
      netQuantity: Math.round(totalSandM3 * 10) / 10,
      netUnit: 'm³',
      orderQuantity: totalSandTonnes,
      commercialUnit: `MT (${totalSandBrass} Brass)`,
      specification: 'IS 1542 / IS 2116 graded fine aggregate',
      estimatedCost: Math.round(totalSandTonnes * 1250),
    },
    {
      id: 'ord_tiles',
      category: 'flooring',
      item: 'Flooring Tiles & Finish Stone + Skirting',
      netQuantity: Math.round(totalFlooringAreaM2 * 10) / 10,
      netUnit: 'm²',
      orderQuantity: tileBoxesRequired,
      commercialUnit: `Boxes (1.44 m²/box) + ${tileAdhesiveBags20Kg} Adhesive Bags (20kg)`,
      specification: `${flooringBreakdown.map((f) => `${f.label}: ${f.areaM2}m²`).join(' · ') || '600×600mm'} + ${totalSkirtingLengthM.toFixed(1)}m skirting`,
      estimatedCost: Math.round(flooringCost * 0.72),
    },
    {
      id: 'ord_paint',
      category: 'paint',
      item: 'Interior & Exterior Acrylic Emulsion + Wall Putty',
      netQuantity: Math.round(totalPlasterM2 * 10) / 10,
      netUnit: 'm²',
      orderQuantity: paintBuckets20L,
      commercialUnit: `20L Paint Drums (${totalPaintLiters} L) + ${puttyBags40Kg} Putty Bags (40kg)`,
      specification: '1 coat primer + 2 coats finish emulsion',
      estimatedCost: Math.round(paintCost * 0.65),
    }
  );

  if (doorsCount > 0 || windowsCount > 0 || ventilatorsCount > 0) {
    orderQuantities.push({
      id: 'ord_openings',
      category: 'openings',
      item: 'Doors, Windows & Ventilator Assemblies',
      netQuantity: Math.round(totalOpeningsAreaM2 * 100) / 100,
      netUnit: 'm²',
      orderQuantity: doorsCount + windowsCount + ventilatorsCount,
      commercialUnit: `Sets (${doorsCount} Doors · ${windowsCount} Windows · ${ventilatorsCount} Vent.)`,
      specification: openingSchedule.map((o) => `${o.mark}: ${o.count}×(${o.sizeLabel})`).join(', '),
      estimatedCost: openingsCost,
    });
  }

  if (railingLen > 0) {
    orderQuantities.push({
      id: 'ord_railing',
      category: 'railing',
      item: 'Balcony / Terrace Glass & SS Railing',
      netQuantity: railingLen,
      netUnit: 'm',
      orderQuantity: Math.ceil(railingLen * 1.03),
      commercialUnit: 'Running Meters (incl. 3% wastage)',
      specification: `${params.railingHeightM || 1.15}m ht. toughened glass / SS balustrade as per detail`,
      estimatedCost: railingCost,
    });
  }

  return {
    clearWallHeightM,
    grossWallAreaM2: Math.round(grossWallAreaM2 * 100) / 100,
    totalOpeningsAreaM2: Math.round(totalOpeningsAreaM2 * 100) / 100,
    netExtWallAreaM2: Math.round(netExtWallAreaM2 * 100) / 100,
    netIntWallAreaM2: Math.round(netIntWallAreaM2 * 100) / 100,
    extMasonryVolumeM3: Math.round(extMasonryVolumeM3 * 100) / 100,
    intMasonryVolumeM3: Math.round(intMasonryVolumeM3 * 100) / 100,
    parapetMasonryVolumeM3: Math.round(parapetMasonryVolumeM3 * 100) / 100,
    parapetWallLengthM: Math.round(parapetWallLen * 10) / 10,
    railingLengthM: railingLen,
    railingCost,
    totalMasonryVolumeM3: Math.round(totalMasonryVolumeM3 * 100) / 100,
    singleBlockVolumeM3: Math.round(singleBlockVolumeM3 * 10000) / 10000,
    totalBlocksRequired,
    internalPlasterAreaM2: Math.round(internalPlasterAreaM2 * 100) / 100,
    externalPlasterAreaM2: Math.round(externalPlasterAreaM2 * 100) / 100,
    ceilingPlasterAreaM2: Math.round(ceilingPlasterAreaM2 * 100) / 100,
    totalFlooringAreaM2: Math.round(totalFlooringAreaM2 * 100) / 100,
    totalSkirtingLengthM: Math.round(totalSkirtingLengthM * 100) / 100,
    flooringCost,
    skirtingCost,
    ancillaryCost,
    flooringBreakdown,
    ancillarySchedules,
    doorsCount,
    windowsCount,
    ventilatorsCount,
    openingsCost,
    openingSchedule,
    orderQuantities,
    totalCost,
  };
}
