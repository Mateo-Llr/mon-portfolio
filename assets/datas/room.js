import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { OutlinePass } from "three/addons/postprocessing/OutlinePass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { loadSharedModel, onIdle, onVisible, loadSharedTexture, loadSharedPixelData, clearSharedCache } from "./model-cache.js?v=alpha-cutout-2";
import { drawProjectScreen } from "./screen-renderer.js?v=menu-themes-2";
import { createDaylight, sunPositionAt, moonPositionAt } from "./daylight.js?v=daylight-4";

// Correctif des "coutures" entre polygones : avec l'antialiasing MSAA du canvas, les pixels de bord
// d'un triangle sont échantillonnés hors du triangle et les coordonnées UV sont alors extrapolées.
// Avec des textures en NearestFilter (palettes de couleurs), cela pioche le texel voisin et dessine
// un fin liseré sur chaque arête. Le qualificatif `centroid` force l'interpolation à l'intérieur
// du triangle. Ce patch doit s'exécuter avant la compilation du premier shader.
["uv_pars_vertex", "uv_pars_fragment"].forEach((chunkName) => {
  const chunk = THREE.ShaderChunk[chunkName];
  if (typeof chunk === "string" && !chunk.includes("centroid")) {
    THREE.ShaderChunk[chunkName] = chunk.replace(/varying (highp |mediump |lowp )?vec2/g, "centroid varying $1vec2");
  }
});

function material(color, roughness = 0.72, metalness = 0) {
  return new THREE.MeshStandardMaterial({ color, roughness, metalness });
}

function wallpaperMaterial(width = 1, height = 1, direction = "x") {
  const texture = loadSharedTexture("assets/textures/wallpaper.png", { colorSpace: THREE.SRGBColorSpace }).clone();
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.center.set(0.5, 0.5);

  let repeatX = Math.max(width / 1.6, 0.25);
  let repeatY = Math.max(height / 1.6, 0.25);

  texture.rotation = 0;

  texture.repeat.set(repeatX, repeatY);
  return new THREE.MeshStandardMaterial({
    map: texture,
    color: 0xf0efd8,
    roughness: 0.95,
    metalness: 0
  });
}

function box(width, height, depth, surface, position, rotation = [0, 0, 0]) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, height, depth), surface);
  mesh.position.set(...position);
  mesh.rotation.set(...rotation);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

function mapScreenUvs(screenMesh) {
  const geometry = screenMesh.geometry;
  const position = geometry.attributes.position;
  const uv = new Float32Array(position.count * 2);
  const bounds = new THREE.Box3().setFromBufferAttribute(position);
  const size = new THREE.Vector3();
  bounds.getSize(size);

  for (let index = 0; index < position.count; index += 1) {
    const x = position.getX(index);
    const y = position.getY(index);
    uv[index * 2] = 1 - (x - bounds.min.x) / size.x;
    uv[index * 2 + 1] = (y - bounds.min.y) / size.y;
  }

  geometry.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  return geometry.attributes.uv;
}

function furnitureGroup(scene, id, label) {
  const group = new THREE.Group();
  group.name = id;
  group.userData.editorLabel = label;
  scene.add(group);
  return group;
}

function addDynamicSky(scene, getHour) {
  const skyboxCube = new THREE.CubeTexture([]);
  skyboxCube.colorSpace = THREE.SRGBColorSpace;
  scene.background = skyboxCube;
  scene.environment = skyboxCube;

  const sun = new THREE.Mesh(new THREE.SphereGeometry(0.7, 16, 8), new THREE.MeshBasicMaterial({ color: 0xffd47a }));
  const moon = new THREE.Mesh(new THREE.SphereGeometry(0.45, 16, 8), new THREE.MeshBasicMaterial({ color: 0xd9e7ff }));
  sun.userData.depthIgnore = true; // exclus de la passe de profondeur des rayons
  moon.userData.depthIgnore = true;
  scene.add(sun, moon);

  const skyboxFaces = [];
  const originalSkyboxFaces = [];

  function buildSkyboxFromCrossTexture(image) {
    if (!image) return [];
    const faceWidth = image.width / 4;
    const faceHeight = image.height / 3;
    const layout = [
      { key: "px", sx: 2, sy: 1 },
      { key: "nx", sx: 0, sy: 1 },
      { key: "py", sx: 1, sy: 0 },
      { key: "ny", sx: 1, sy: 2 },
      { key: "pz", sx: 1, sy: 1 },
      { key: "nz", sx: 3, sy: 1 }
    ];

    const generatedFaces = layout.map(({ sx, sy }) => {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(faceWidth));
      canvas.height = Math.max(1, Math.floor(faceHeight));
      const context = canvas.getContext("2d");
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, sx * faceWidth, sy * faceHeight, faceWidth, faceHeight, 0, 0, canvas.width, canvas.height);
      return canvas;
    });

    return generatedFaces;
  }

  // Régénérer les 6 faces + le cubemap d'environnement (PMREM) coûte cher et
  // provoquait un à-coup toutes les 60 s. On ne le refait que lorsque la teinte
  // a réellement changé (pas de 1/48, imperceptible).
  let lastSkyTintStep = -1;
  function applySkyboxTint(daylight) {
    if (!skyboxFaces.length) return;
    const tintStep = Math.round(daylight * 48);
    if (tintStep === lastSkyTintStep) return;
    lastSkyTintStep = tintStep;

    const nightTint = new THREE.Color(0x30496b);
    const dayTint = new THREE.Color(0xeaf6ff);
    const baseTint = new THREE.Color().lerpColors(nightTint, dayTint, daylight);

    skyboxFaces.forEach((canvas, index) => {
      const context = canvas.getContext("2d");
      const source = originalSkyboxFaces[index];
      context.save();
      context.globalCompositeOperation = "source-over";
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.drawImage(source, 0, 0);
      context.globalCompositeOperation = "multiply";
      context.fillStyle = `rgb(${Math.round(baseTint.r * 255)}, ${Math.round(baseTint.g * 255)}, ${Math.round(baseTint.b * 255)})`;
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.restore();
    });

    skyboxCube.images = skyboxFaces;
    skyboxCube.needsUpdate = true;
  }

  function updateSky() {
    const hour = getHour();
    const sunrise = 6.5;
    const sunset = 21.5;
    const daylight = THREE.MathUtils.clamp(Math.sin(((hour - sunrise) / (sunset - sunrise)) * Math.PI), 0, 1);

    if (skyboxFaces.length) {
      applySkyboxTint(daylight);
    }

    sunPositionAt(hour, sun.position);
    moonPositionAt(hour, moon.position);
    sun.visible = daylight > 0.08;
    moon.visible = daylight < 0.72;
  }

  new THREE.TextureLoader().load("assets/textures/skybox.png", (texture) => {
    const expandedFaces = buildSkyboxFromCrossTexture(texture.image);
    if (!expandedFaces.length) return;
    skyboxFaces.length = 0;
    skyboxFaces.push(...expandedFaces);
    originalSkyboxFaces.length = 0;
    originalSkyboxFaces.push(...expandedFaces.map((canvas) => {
      const source = document.createElement("canvas");
      source.width = canvas.width;
      source.height = canvas.height;
      source.getContext("2d").drawImage(canvas, 0, 0);
      return source;
    }));
    skyboxCube.images = skyboxFaces;
    skyboxCube.needsUpdate = true;
    scene.background = skyboxCube;
    scene.environment = skyboxCube;
    lastSkyTintStep = -1;
    updateSky();
  });

  updateSky();
  window.setInterval(updateSky, 60000);
  return updateSky;
}

function centerFurniturePivot(group, pivot = null) {
  const bounds = new THREE.Box3().setFromObject(group);
  const center = pivot || bounds.getCenter(new THREE.Vector3());
  group.position.copy(center);
  group.children.forEach((child) => child.position.sub(center));
  return group;
}

// Wraps a loaded OBJ model (whose own origin sits wherever the .obj file
// happens to place it - often a corner or a foot, not the visual center) in
// an outer pivot Group centered on the model's horizontal (X/Z) footprint.
// Vertical (Y) placement is left untouched so existing "resting height"
// tuning still applies. Callers should thereafter set position/rotation on
// the returned pivot (not on the raw model), and add any attached props
// (labels, lights, glows) to `rawModel` so they keep their position
// relative to the model's own geometry instead of jumping to the new pivot
// origin.
function centerModelPivot(rawModel) {
  const bounds = new THREE.Box3().setFromObject(rawModel);
  const center = bounds.getCenter(new THREE.Vector3());
  center.y = 0;
  rawModel.position.sub(center);
  const pivot = new THREE.Group();
  pivot.add(rawModel);
  return pivot;
}

function fitModelToHeight(model, targetHeight) {
  if (!model) return model;
  const bounds = new THREE.Box3().setFromObject(model);
  const size = new THREE.Vector3();
  bounds.getSize(size);
  const currentHeight = Math.max(size.y || 1, 0.001);
  model.scale.setScalar(targetHeight / currentHeight);
  return model;
}

function addWindow(scene, x, width, height, y = 5.25, z = -6.055, hasSill = true) {
  const glass = new THREE.MeshPhysicalMaterial({ color: 0x8fcbd3, transparent: true, opacity: 0.16, roughness: 0.05, metalness: 0, depthWrite: false });
  const frame = material(0x272f2c, 0.5);
  const glassPane = box(width, height, 0.1, glass, [x, y, z]);
  glassPane.castShadow = false; // la lumière doit traverser la vitre
  glassPane.receiveShadow = false;
  glassPane.userData.depthIgnore = true;
  scene.add(glassPane);
  scene.add(box(0.12, height + 0.24, 0.16, frame, [x - width / 2, y, z + 0.11]));
  scene.add(box(0.12, height + 0.24, 0.16, frame, [x + width / 2, y, z + 0.11]));
  scene.add(box(width + 0.24, 0.12, 0.16, frame, [x, y - height / 2, z + 0.11]));
  scene.add(box(width + 0.24, 0.12, 0.16, frame, [x, y + height / 2, z + 0.11]));
  scene.add(box(0.1, height, 0.17, frame, [x, y, z + 0.15]));
  scene.add(box(width, 0.1, 0.17, frame, [x, y, z + 0.15]));
  if (hasSill) scene.add(box(width + 0.7, 0.16, 0.45, frame, [x, y - height / 2 - 0.22, z + 0.3]));
}

function createPropLabel(title, options = {}) {
  const { fontSize = 48, fontWeight = 600, strokeWidth = 0, width = 0.68, height = 0.09, canvasWidth = 512, canvasHeight = 64, textAlign = "center", textPadding = 0, backgroundColor = "#f4e8ca", textColor = "#111713", outlineColor = "#111713" } = options;
  const labelCanvas = document.createElement("canvas");
  labelCanvas.width = canvasWidth;
  labelCanvas.height = canvasHeight;
  const labelContext = labelCanvas.getContext("2d");
  if (backgroundColor !== "transparent") {
    labelContext.fillStyle = backgroundColor;
    labelContext.fillRect(0, 0, labelCanvas.width, labelCanvas.height);
  }
  labelContext.fillStyle = textColor;
  labelContext.font = `${fontWeight} ${fontSize}px 'Space Grotesk', sans-serif`;
  labelContext.textAlign = textAlign;
  labelContext.textBaseline = "middle";
  const textX = textAlign === "left" ? textPadding : textAlign === "right" ? canvasWidth - textPadding : canvasWidth / 2;
  if (strokeWidth > 0) {
    labelContext.lineWidth = strokeWidth;
    labelContext.strokeStyle = outlineColor;
    labelContext.strokeText(title.replace("<br>", " "), textX, labelCanvas.height / 2);
  }
  labelContext.fillText(title.replace("<br>", " "), textX, labelCanvas.height / 2);
  const labelTexture = new THREE.CanvasTexture(labelCanvas);
  labelTexture.colorSpace = THREE.SRGBColorSpace;
  labelTexture.minFilter = THREE.NearestFilter;
  labelTexture.magFilter = THREE.NearestFilter;
  return new THREE.Mesh(new THREE.PlaneGeometry(width, height), new THREE.MeshBasicMaterial({ map: labelTexture, transparent: backgroundColor === "transparent" }));
}

function addShelf(scene, shelves, x, y, z, withInteractiveContent = true, objectId = "shelf") {
  const group = furnitureGroup(scene, objectId, objectId === "shelf" ? "Étagère" : "Deuxième étagère");
  group.position.set(x, y, z);

    loadSharedModel("assets/models/furniture/shelf.mtl", "assets/models/furniture/shelf.obj").then((template) => {
    const model = template.clone();
    model.name = "shelf-model";
    fitModelToHeight(model, 5.1);
    model.rotation.y = Math.PI / 2;
    model.position.set(0, 0.15, 0);
    model.traverse((part) => {
      if (!part.isMesh) return;
      part.castShadow = true;
      part.receiveShadow = true;
      const materials = Array.isArray(part.material) ? part.material : [part.material];
      materials.forEach((materialItem) => {
        if (!materialItem.map) return;
        materialItem.map.magFilter = THREE.NearestFilter;
        materialItem.map.minFilter = THREE.NearestFilter;
        materialItem.map.anisotropy = 1;
        materialItem.map.needsUpdate = true;
      });
    });
    group.add(model);
    if (!withInteractiveContent) return;

    const shelfSkillsLabel = createPropLabel("MES COMPÉTENCES", {
      fontSize: 140,
      fontWeight: 700,
      strokeWidth: 10,
      width: 2.95,
      height: 0.74,
      canvasWidth: 1600,
      canvasHeight: 280,
      textColor: "#ffffff",
      outlineColor: "#111713",
      backgroundColor: "transparent"
    });
    shelfSkillsLabel.name = "shelf-skills-label";
    shelfSkillsLabel.position.set(0, 5.4, -0.25);
    shelfSkillsLabel.rotation.y = -Math.PI / 2;
    shelfSkillsLabel.material.side = THREE.FrontSide;
    shelfSkillsLabel.material.depthTest = true;
    shelfSkillsLabel.material.depthWrite = true;
    shelfSkillsLabel.renderOrder = 30;
    shelfSkillsLabel.userData.interactionType = "camera";
    shelfSkillsLabel.userData.cameraIndex = 5;
    group.add(shelfSkillsLabel);

    const returnShelfButton = new THREE.Mesh(
      new THREE.BoxGeometry(1.15, 0.52, 0.7),
      new THREE.MeshStandardMaterial({ color: 0x2a1f1d, roughness: 0.78, metalness: 0.12 })
    );
    returnShelfButton.name = "shelf-return-button";
    returnShelfButton.position.set(-0.45, 1.25, 0.05);
    returnShelfButton.rotation.y = -Math.PI / 2;
    returnShelfButton.userData.interactionType = "return";
    group.add(returnShelfButton);

    const shelfReturnHitZone = new THREE.Mesh(
      new THREE.BoxGeometry(2.3, 1.05, 0.9),
      new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide })
    );
    shelfReturnHitZone.name = "shelf-return-hit-zone";
    shelfReturnHitZone.position.copy(returnShelfButton.position);
    shelfReturnHitZone.rotation.copy(returnShelfButton.rotation);
    shelfReturnHitZone.userData.interactionType = "return";
    group.add(shelfReturnHitZone);

    const returnShelfLabel = createPropLabel("RETOUR", {
      fontSize: 62,
      fontWeight: 700,
      strokeWidth: 4,
      width: 0.92,
      height: 0.22,
      canvasWidth: 500,
      canvasHeight: 160,
      textColor: "#ffffff",
      outlineColor: "#111713",
      backgroundColor: "transparent"
    });
    returnShelfLabel.position.set(0, 0.06, 0.38);
    returnShelfButton.add(returnShelfLabel);
  }, (error) => console.error("Impossible de charger le modèle d'étagère.", error));

  return group;
}

export function createRoomScene(container, projects = [], options = {}) {
  // Texte des crédits (le même que celui du Bloc-notes du Bureau), affiché sur le panneau en liège.
  const creditsText = typeof options.creditsText === "string" ? options.creditsText : "";
  const POSITION_STORAGE_KEY = "mateo-portfolio-room-positions";
  const CAMERA_STORAGE_KEY = "mateo-portfolio-camera-positions";
  const CAMERA_FILE_PATH = "assets/datas/camera.json";
  const ROOM_LAYOUT_VERSION = 2;
  let configuredPositions = {};
  let configuredCameraPositions = [];
  let presentationCameraPose = null;
  let mainCameraPose = null;
  const scene = new THREE.Scene();
  window.__roomDebug = { scene, camera: null, editor: null };
  const CAMERA_FOV = 45;
  const CAMERA_REFERENCE_ASPECT = 16 / 9;
  const camera = new THREE.PerspectiveCamera(CAMERA_FOV, 1, 0.1, 100);
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "high-performance" });
  renderer.setClearColor(0x202823, 1); // même couleur que .room-model : identique à l'ancien canvas transparent
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  // Détection "appareil faible" + possibilité de forcer : ajouter ?quality=high (ou low) à l'URL.
  const qualityOverride = new URLSearchParams(window.location.search).get("quality");
  // Rendu : le composer (MSAA 4x en HalfFloat + OutputPass) n'est utilisé que pendant un survol, quand le halo
  // blanc de l'OutlinePass est nécessaire. Ajouter ?composer=always à l'URL rétablit l'ancien comportement
  // (composer en permanence) pour comparer le rendu.
  const alwaysUseComposer = new URLSearchParams(window.location.search).get("composer") === "always";
  const lowPowerReasons = [];
  // Qualité haute par défaut. deviceMemory est arrondi/peu fiable : ignoré. Seuls les très petits CPU passent en profil bas.
  if (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 2) lowPowerReasons.push(`hardwareConcurrency=${navigator.hardwareConcurrency}`);
  const lowPowerDevice = qualityOverride === "high" ? false : qualityOverride === "low" ? true : lowPowerReasons.length > 0;
  const qualityProfile = {
    lowPower: lowPowerDevice,
    pixelRatio: lowPowerDevice ? 0.9 : Math.min(window.devicePixelRatio, 1.15),
    shadowMapSize: lowPowerDevice ? 1024 : 2048
  };
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, qualityProfile.pixelRatio));
  console.info(`[room] qualité : ${qualityProfile.lowPower ? "basse" : "haute"}`, { qualityOverride, reducedMotion, lowPowerReasons });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = !qualityProfile.lowPower;
  renderer.shadowMap.type = qualityProfile.lowPower ? THREE.BasicShadowMap : THREE.PCFSoftShadowMap;
  if (THREE.NeutralToneMapping !== undefined) {
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.toneMappingExposure = 1;
  }

  // Post-processing pipeline used only to draw the white hover halo around
  // a trophy's outer silhouette (OutlinePass draws a true silhouette edge
  // from the object's screen-space shape, not per-polygon lines), so it
  // renders one clean contour instead of tracing every facet of the model.
  // Le composer est désormais le SEUL chemin de rendu (survol ou non) : l'image reste donc identique
  // en permanence. Sa cible de rendu est multi-échantillonnée (MSAA) pour conserver un antialiasing
  // équivalent à celui du canvas ; sans cela, le rendu paraîtrait plus "coupant" (crénelé).
  const composerTarget = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    samples: qualityProfile.lowPower ? 2 : 4
  });
  const composer = new EffectComposer(renderer, composerTarget);
  const renderPass = new RenderPass(scene, camera);
  composer.addPass(renderPass);
  const outlinePass = new OutlinePass(new THREE.Vector2(1, 1), scene, camera);
  outlinePass.edgeStrength = 4;
  outlinePass.edgeGlow = 0.4;
  outlinePass.edgeThickness = 1.2;
  outlinePass.pulsePeriod = 0;
  outlinePass.visibleEdgeColor.set(0xffffff);
  outlinePass.hiddenEdgeColor.set(0xffffff);
  outlinePass.selectedObjects = [];
  composer.addPass(outlinePass);
  composer.addPass(new OutputPass());

  // A small anchor parented to the camera itself: anything placed inside it
  // stays glued to the same spot on screen (front-left, always "in front")
  // no matter where the camera moves or looks, which is what lets a
  // showcased trophy stay put in the foreground while the room camera is
  // otherwise free to keep doing its normal thing behind it.
  const trophyShowcaseAnchor = new THREE.Object3D();
  function updateTrophyShowcaseAnchor() {
    const isMobile = window.matchMedia?.("(max-width: 760px)")?.matches;
    const isCompactMobile = window.matchMedia?.("(max-width: 380px)")?.matches;
    trophyShowcaseAnchor.position.set(isMobile ? 0 : -0.9, isCompactMobile ? 1.55 : isMobile ? 1.35 : -0.42, -2.8);
  }
  updateTrophyShowcaseAnchor();
  camera.add(trophyShowcaseAnchor);
  scene.add(camera);
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;
  function getResponsiveCameraFov(aspect) {
    const safeAspect = Math.max(0.35, aspect || CAMERA_REFERENCE_ASPECT);
    const referenceHalfFov = THREE.MathUtils.degToRad(CAMERA_FOV / 2);
    const halfFov = Math.atan(Math.tan(referenceHalfFov) * CAMERA_REFERENCE_ASPECT / safeAspect);
    return THREE.MathUtils.clamp(THREE.MathUtils.radToDeg(halfFov * 2), CAMERA_FOV, 104);
  }

  function updateCameraProjection(width = container.clientWidth, height = container.clientHeight) {
    const aspect = width / Math.max(1, height);
    camera.aspect = aspect;
    camera.fov = getResponsiveCameraFov(aspect);
    camera.updateProjectionMatrix();
  }

  function markShadowsDirty() {
    renderer.shadowMap.needsUpdate = true;
  }

  function refreshEditorObjectOptions() {
    const select = document.querySelector("#editor-object");
    if (!select) return;
    const currentValue = select.value;
    const options = getEditorObjects().map(({ id, label }) => `<option value="${id}">${label}</option>`).join("");
    select.innerHTML = options;
    if (currentValue && [...select.options].some((option) => option.value === currentValue)) {
      select.value = currentValue;
    } else if (select.options.length) {
      select.value = select.options[0].value;
    }
    if (editor.selected) {
      editor.selected = getEditorObjects().find((entry) => entry.id === editor.selected.id) || null;
      if (editor.selected) syncEditorFields();
    }
  }

  function attachTrophy(shelfGroup, { id, label, modelPath, objPath, scale = 0.62, position = [0.18, 1.62, -0.08], rotationY = -0.9, showcaseRotationYDegrees = null }) {
    if (!shelfGroup) return;
    loadSharedModel(modelPath, objPath).then((template) => {
      const rawTrophy = template.clone();
      const trophy = centerModelPivot(rawTrophy);
      trophy.name = id;
      trophy.userData.showcaseRotationYDegrees = showcaseRotationYDegrees;
      trophy.scale.setScalar(scale);
      trophy.rotation.y = rotationY;
      trophy.position.set(...position);
      rawTrophy.traverse((part) => {
        if (!part.isMesh) return;
        part.castShadow = true;
        part.receiveShadow = true;
        const materials = Array.isArray(part.material) ? part.material : [part.material];
        materials.forEach((material) => {
          if (!material.map) return;
          material.map.magFilter = THREE.NearestFilter;
          material.map.minFilter = THREE.NearestFilter;
          material.map.anisotropy = 1;
          material.map.needsUpdate = true;
        });
      });
      shelfGroup.add(trophy);
      applyConfiguredPosition(id, trophy);
      registerShelfTrophy(trophy);
      refreshEditorObjectOptions();
    }, (error) => console.error(`Impossible de charger le trophée ${label} sur l'étagère.`, error));
  }

  function attachScratchTrophy(shelfGroup) {
    attachTrophy(shelfGroup, {
      id: "scratch-trophy",
      label: "Scratch",
      modelPath: "assets/models/trophies/trophy_scratch.mtl",
      objPath: "assets/models/trophies/trophy_scratch.obj",
      scale: 0.62,
      position: [0.18, 1.62, -0.08],
      rotationY: -0.9
    });
  }

  function attachPythonTrophy(shelfGroup) {
    attachTrophy(shelfGroup, {
      id: "python-trophy",
      label: "Python",
      modelPath: "assets/models/trophies/trophy_python.mtl",
      objPath: "assets/models/trophies/trophy_python.obj",
      scale: 0.62,
      position: [-0.68, 1.62, -0.08],
      rotationY: 0.8
    });
  }

  function attachCSharpTrophy(shelfGroup) {
    attachTrophy(shelfGroup, {
      id: "csharp-trophy",
      label: "C#",
      modelPath: "assets/models/trophies/trophy_csharp.mtl",
      objPath: "assets/models/trophies/trophy_csharp.obj",
      scale: 0.62,
      position: [-1.52, 1.62, -0.08],
      rotationY: -0.4
    });
  }

  function attachHTMLTrophy(shelfGroup) {
    attachTrophy(shelfGroup, {
      id: "html-trophy",
      label: "HTML",
      modelPath: "assets/models/trophies/trophy_html.mtl",
      objPath: "assets/models/trophies/trophy_html.obj",
      scale: 0.62,
      position: [-2.46, 1.62, -0.08],
      rotationY: -0.6
    });
  }

  function attachGodotTrophy(shelfGroup) {
    attachTrophy(shelfGroup, {
      id: "godot-trophy",
      label: "Godot",
      modelPath: "assets/models/godot.mtl",
      objPath: "assets/models/godot.obj",
      scale: 0.62,
      position: [-3.28, 1.62, -0.08],
      rotationY: 0.2
    });
  }

  function attachCSSTrophy(shelfGroup) {
    attachTrophy(shelfGroup, {
      id: "css-trophy",
      label: "CSS",
      modelPath: "assets/models/trophies/trophy_css.mtl",
      objPath: "assets/models/trophies/trophy_css.obj",
      scale: 0.62,
      position: [-4.08, 1.62, -0.08],
      rotationY: 0.4
    });
  }

  function attachJavaScriptTrophy(shelfGroup) {
    attachTrophy(shelfGroup, {
      id: "javascript-trophy",
      label: "JavaScript",
      modelPath: "assets/models/trophies/trophy_javascript.mtl",
      objPath: "assets/models/trophies/trophy_javascript.obj",
      scale: 0.62,
      position: [-4.9, 1.62, -0.08],
      rotationY: -0.2
    });
  }

  function attachLinuxPenguin(shelfGroup) {
    attachTrophy(shelfGroup, {
      id: "linux-penguin",
      label: "Linux Penguin",
      modelPath: "assets/models/linux_penguin.mtl",
      objPath: "assets/models/linux_penguin.obj",
      scale: 0.62,
      position: [0.95, 1.62, -0.08],
      rotationY: 0.2
    });
  }

  function attachPHPElephant(shelfGroup) {
    attachTrophy(shelfGroup, {
      id: "php-elephant",
      label: "PHP Elephant",
      modelPath: "assets/models/php_elephant.mtl",
      objPath: "assets/models/php_elephant.obj",
      scale: 0.62,
      position: [1.1, 1.62, -0.08],
      rotationY: 0.2,
      showcaseRotationYDegrees: -120
    });
  }

  function attachSQLTrophy(shelfGroup) {
    attachTrophy(shelfGroup, {
      id: "sql-trophy",
      label: "SQL",
      modelPath: "assets/models/sql.mtl",
      objPath: "assets/models/sql.obj",
      scale: 0.62,
      position: [0, 4.4, -0.5],
      rotationY: 0
    });
  }

  function attachGitHubOctocat(shelfGroup) {
    attachTrophy(shelfGroup, {
      id: "github-octocat",
      label: "GitHub Octocat",
      modelPath: "assets/models/octocat/github_octocat.mtl",
      objPath: "assets/models/octocat/github_octocat.obj",
      scale: 0.62,
      position: [0.85, 4.43, 0.417],
      rotationY: 0
    });
  }

  function attachJavaCUPTrophy(shelfGroup) {
    attachTrophy(shelfGroup, {
      id: "java-cup-trophy",
      label: "Java",
      modelPath: "assets/models/java_cup.mtl",
      objPath: "assets/models/java_cup.obj",
      scale: 0.62,
      position: [0, 4.4, 0.5],
      rotationY: 0
    });
  }

  function prepareRoomModel(model) {
    const cullingStates = [];
    model.traverse((part) => {
      if (!part.isMesh) return;
      cullingStates.push([part, part.frustumCulled]);
      part.frustumCulled = false;
    });
    model.visible = true;
    const compile = renderer.compileAsync
      ? renderer.compileAsync(scene, camera)
      : Promise.resolve().then(() => renderer.compile(scene, camera));
    return compile.catch(() => {}).then(() => {
      cullingStates.forEach(([part, frustumCulled]) => {
        part.frustumCulled = frustumCulled;
      });
    });
  }
  container.appendChild(renderer.domElement);

  const floorTexture = loadSharedTexture("assets/textures/floor_wood.png");
  floorTexture.wrapS = THREE.RepeatWrapping;
  floorTexture.wrapT = THREE.RepeatWrapping;
  floorTexture.repeat.set(2.6, 2.2);
  const floor = new THREE.MeshStandardMaterial({ map: floorTexture, roughness: 0.9, metalness: 0 });
  const kitchenFloorTexture = loadSharedTexture("assets/textures/floor_kitchen.png");
  kitchenFloorTexture.wrapS = THREE.RepeatWrapping;
  kitchenFloorTexture.wrapT = THREE.RepeatWrapping;
  kitchenFloorTexture.repeat.set(2.2, 2.2);
  const wall = (width = 1, height = 1, direction = "x") => wallpaperMaterial(width, height, direction);
  const trim = material(0x303b36, 0.78);
  const darkWood = material(0x44382d, 0.88);
  const tabletop = material(0x9a7954, 0.82);
  const upholstery = material(0x68736b, 0.98);
  const rug = material(0x3e514b, 1);
  const kitchenFloor = new THREE.MeshStandardMaterial({ map: kitchenFloorTexture, roughness: 0.9, metalness: 0 });
  const diningFloor = material(0x48a9bb, 0.95);
  const livingFloor = material(0x39765e, 0.95);
  const presentationCamera = {
    position: { x: -4.709, y: 2.924, z: 1.412 },
    rotation: { x: 0.078, y: 0.181 }
  };
  const roomTime = { overrideMinutes: null };
  const getRoomHour = () => {
    if (roomTime.overrideMinutes !== null) return roomTime.overrideMinutes / 60;
    const date = new Date();
    return date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600;
  };

  const refreshSky = addDynamicSky(scene, getRoomHour);
  scene.add(createWorldTitleLabel());

  scene.add(box(23, 0.25, 17, floor, [0, -0.15, 1.5]));
  scene.add(box(9.8, 0.18, 5.5, kitchenFloor, [-7.2, -0.06, 7.5]));
  scene.add(box(3.7, 9, 0.25, wall(3.7, 9, "x"), [-9.65, 4.35, -6.2]));
  scene.add(box(3.4, 9, 0.25, wall(3.4, 9, "x"), [-1.9, 4.35, -6.2]));
  scene.add(box(1.7, 9, 0.25, wall(1.7, 9, "x"), [10.65, 4.35, -6.2]));
  scene.add(box(4.2, 3.35, 0.25, wall(4.2, 3.35, "x"), [-5.7, 1.675, -6.2]));
  scene.add(box(4.2, 2.15, 0.25, wall(4.2, 2.15, "x"), [-5.7, 7.925, -6.2]));
  scene.add(box(10, 0.55, 0.25, wall(10, 0.55, "x"), [4.8, 8.725, -6.2]));
  scene.add(box(23, 0.18, 0.4, trim, [0, 0.03, -5.98]));
  scene.add(box(23, 0.14, 0.3, trim, [0, 8.6, -5.92]));
  const ceilingLight = new THREE.PointLight(0xffd6a0, 18, 17, 1.6);
  ceilingLight.position.set(0, 8.05, 0.4);
  ceilingLight.castShadow = !qualityProfile.lowPower;
  if (!qualityProfile.lowPower) {
    ceilingLight.shadow.mapSize.set(qualityProfile.shadowMapSize, qualityProfile.shadowMapSize);
    ceilingLight.shadow.camera.near = 0.3;
    ceilingLight.shadow.camera.far = 17;
    ceilingLight.shadow.bias = -0.00008;
    ceilingLight.shadow.radius = 24;
  }
  scene.add(ceilingLight);

  addWindow(scene, -5.7, 4.2, 3.5, 5.1, -6.055, true);
  addDiningTable(scene, tabletop, darkWood);

  requestAnimationFrame(() => onIdle(() => {
    scene.add(box(0.25, 9, 17, wall(17, 9, "z"), [-11.5, 4.35, 1.5]));
    scene.add(box(0.25, 9, 5, wall(5, 9, "z"), [-2.5, 4.35, 7.2]));
    scene.add(box(0.25, 9, 12.8, wall(12.8, 9, "z"), [11.5, 4.35, -0.2]));
    scene.add(box(14, 9, 0.25, wall(14, 9, "x"), [4.5, 4.35, 4.8]));
    scene.add(box(9, 9, 0.25, wall(9, 9, "x"), [-7, 4.35, 9.5]));
    scene.add(box(23, 0.15, 0.25, trim, [0, 0.08, 8.9]));
    const ceiling = material(0x29322f, 0.96);
    scene.add(box(23, 0.22, 17, ceiling, [0, 8.85, 1.5]));
    scene.add(box(4.2, 0.08, 2.2, material(0x171e1c, 0.9), [-1.5, 8.71, 0.2]));
    const ceilingFixture = new THREE.Group();
    ceilingFixture.name = "ceiling-light";
    const ceilingMount = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.12, 8), material(0x272b28, 0.5));
    ceilingMount.position.set(0, 8.65, 0.4);
    const ceilingShade = new THREE.Mesh(new THREE.CylinderGeometry(0.62, 0.42, 0.28, 8), new THREE.MeshStandardMaterial({ color: 0xcaa867, emissive: 0x8c6a32, emissiveIntensity: 0.65, roughness: 0.45 }));
    ceilingShade.position.set(0, 8.35, 0.4);
    ceilingShade.castShadow = true;
    ceilingFixture.add(ceilingMount, ceilingShade);
    scene.add(ceilingFixture);
    addWindow(scene, 4.8, 10, 8.4, 4.25, -6.055, false);
    addKitchen(scene, material(0xd28a2d, 0.78), darkWood);
    addSofaL(scene, upholstery, darkWood);
    addCoffeeTable(scene, tabletop, darkWood);
    addShelf(scene, [[0xc05262, 0, 0.25], [0x9b4e39, 1, 0], [0xd29b48, 2, 0.1], [0x6f8f6d, 3, 0]], 9.8, 2.6, 5.2);
    addShelf(scene, [], 10.8, -0.15, -4, false, "shelf-secondary");
    addShelf(scene, [], 10.8, -0.15, -1.8, false, "shelf-tertiary");
    const shelf = scene.getObjectByName("shelf");
    attachScratchTrophy(shelf);
    attachPythonTrophy(shelf);
    attachCSharpTrophy(shelf);
    attachHTMLTrophy(shelf);
    attachGodotTrophy(shelf);
    attachCSSTrophy(shelf);
    attachJavaScriptTrophy(shelf);
    attachLinuxPenguin(shelf);
    attachPHPElephant(shelf);
    const skillsShelf = scene.getObjectByName("shelf-tertiary");
    attachSQLTrophy(skillsShelf);
    attachGitHubOctocat(skillsShelf);
    attachJavaCUPTrophy(skillsShelf);
    const tvStand = furnitureGroup(scene, "tv-stand", "Meuble TV");
    tvStand.add(box(5.8, 0.32, 0.9, darkWood, [6.0, 0.62, -5.15]));
    tvStand.add(box(5.6, 0.12, 0.95, tabletop, [6.0, 0.82, -5.15]));
    const tvStandLabel = createPropLabel("MES RÉALISATIONS", { fontSize: 86, fontWeight: 700, strokeWidth: 12, width: 5.5, height: 0.75, canvasWidth: 1032, canvasHeight: 160, textAlign: "left", textPadding: 0, backgroundColor: "transparent", textColor: "#ffffff", outlineColor: "#111713" });
    tvStandLabel.position.set(6.0, 0.89, -5.15);
    tvStandLabel.rotation.x = -Math.PI / 2;
    tvStandLabel.name = "projects-label";
    tvStand.add(tvStandLabel);
    centerFurniturePivot(tvStand);

    const plant = furnitureGroup(scene, "plant", "Plante");
    const plantBase = new THREE.Vector3(-7.4, 0.06, -2.7);
    plant.position.copy(plantBase);
    const plantVisual = new THREE.Group();
    plant.add(plantVisual);
    const plantLabel = createPropLabel("RETOUR", { fontSize: 210, fontWeight: 700, strokeWidth: 12, width: 0.74, height: 0.58, canvasWidth: 1024, canvasHeight: 512, backgroundColor: "transparent", textColor: "#ffffff", outlineColor: "#111713" });
    plantLabel.name = "plant-return-label";
    plantLabel.position.set(0, 0.24, 0.231);
    plantLabel.scale.set(0.62, 0.48, 1);
    plantVisual.add(plantLabel);
    const salonReturnPlant = furnitureGroup(scene, "salon-return-plant", "Plante retour salon");
    salonReturnPlant.userData.editorId = "salon-return-plant";
    salonReturnPlant.userData.editorLabel = "Plante retour salon";
    salonReturnPlant.position.set(9.8, 0.06, 3.7);
    const salonPlantVisual = new THREE.Group();
    salonReturnPlant.add(salonPlantVisual);
    const salonReturnLabel = createPropLabel("RETOUR", { fontSize: 210, fontWeight: 700, strokeWidth: 12, width: 0.74, height: 0.58, canvasWidth: 1024, canvasHeight: 512, backgroundColor: "transparent", textColor: "#ffffff", outlineColor: "#111713" });
    salonReturnLabel.name = "salon-return-plant-label";
    salonReturnLabel.position.set(0, 0.24, 0.231);
    salonReturnLabel.scale.set(0.62, 0.48, 1);
    salonReturnLabel.userData.interactionType = "return";
    salonReturnLabel.userData.returnTargetCameraIndex = 3;
    salonPlantVisual.add(salonReturnLabel);
    loadSharedModel("assets/models/plant_pot/plant_pot.mtl", "assets/models/plant_pot/plant_pot.obj").then((template) => {
      [plantVisual, salonPlantVisual].forEach((visual, index) => {
        const model = template.clone();
        model.name = index === 0 ? "plant-model" : "salon-return-plant-model";
        fitModelToHeight(model, 1.8);
        model.traverse((part) => {
          if (!part.isMesh) return;
          part.castShadow = true;
          part.receiveShadow = true;
          const materials = Array.isArray(part.material) ? part.material : [part.material];
          materials.forEach((materialItem) => {
            if (!materialItem.map) return;
            materialItem.map.colorSpace = THREE.SRGBColorSpace;
            materialItem.map.magFilter = THREE.NearestFilter;
            materialItem.map.minFilter = THREE.NearestFilter;
            materialItem.map.anisotropy = 1;
            materialItem.map.needsUpdate = true;
          });
        });
        visual.add(model);
      });
      markShadowsDirty();
    }, (error) => console.error("Impossible de charger le modèle de plante en pot.", error));
    refreshEditorObjectOptions();
    getEditorObjects().forEach(({ id, object }) => applyConfiguredPosition(id, object));
    addCorkBoard(scene);
    addMyPhoto(scene);
    addSlamWallInfo(scene);
    refreshEditorObjectOptions();
    markShadowsDirty();
  }, { timeout: 700 }));

  const contactCameraIndex = 9;

  function matchesCameraPose(targetPose, candidatePose) {
    if (!targetPose || !candidatePose) return false;
    const targetPosition = new THREE.Vector3(targetPose.position.x, targetPose.position.y, targetPose.position.z);
    const candidatePosition = new THREE.Vector3(candidatePose.position.x, candidatePose.position.y, candidatePose.position.z);
    const positionDelta = targetPosition.distanceTo(candidatePosition);
    const rotationDelta = Math.abs(targetPose.rotation.x - candidatePose.rotation.x) + Math.abs(targetPose.rotation.y - candidatePose.rotation.y);
    return positionDelta < 0.45 && rotationDelta < 0.45;
  }

  function isOnSkillsCameraView() {
    const skillsPose = configuredCameraPositions[5] || presentationCameraPose || presentationCamera;
    const currentPose = { position: camera.position.clone(), rotation: { x: editor.pitch, y: editor.yaw } };
    return matchesCameraPose(currentPose, skillsPose);
  }

  const sunlight = createDaylight({ renderer, scene, camera, qualityProfile });
  window.__roomDebug.daylight = sunlight; // réglages en direct : __roomDebug.daylight.config
  // Appareils faibles : on garde les anciens spots (aucune ombre, aucun volumétrique)
  const windowLights = sunlight.enabled ? [] : [
    { position: [-5.7, 5.1, -5.25], intensity: 0.56, target: [-5.7, 1.5, 0.5] },
    { position: [4.8, 4.25, -5.25], intensity: 0.78, target: [4.8, 1.5, 0.5] }
  ].map(({ position, intensity }) => {
    const light = new THREE.SpotLight(0xffe8c2, intensity, 22, 0.62, 0.35, 1.4);
    light.position.set(...position);
    light.target.position.set(...(position[0] < 0 ? [-5.7, 1.5, 0.5] : [4.8, 1.5, 0.5]));
    light.castShadow = !qualityProfile.lowPower;
    if (!qualityProfile.lowPower) {
      light.shadow.mapSize.set(qualityProfile.shadowMapSize, qualityProfile.shadowMapSize);
      light.shadow.camera.near = 0.2;
      light.shadow.camera.far = 22;
      light.shadow.bias = -0.00004;
      light.shadow.normalBias = 0.12;
      light.shadow.radius = 26;
    }
    scene.add(light);
    scene.add(light.target);
    return light;
  });
  const ambientLight = new THREE.HemisphereLight(0xb8d4cc, 0x302d28, 1.9);
  scene.add(ambientLight);

  // Only ever used as a WebGL texture, so its backing resolution can be
  // raised above the 960x540 logical space drawn by screen-renderer.js
  // without touching any of its coordinates - see television.js for the
  // full explanation of why this removes the pixelated text on phones.
  const screenRenderScale = Math.min(window.devicePixelRatio || 1, 2);
  const screenCanvas = document.createElement("canvas");
  screenCanvas.width = 960 * screenRenderScale;
  screenCanvas.height = 540 * screenRenderScale;
  screenCanvas.getContext("2d").scale(screenRenderScale, screenRenderScale);
  const screenTexture = new THREE.CanvasTexture(screenCanvas);
  screenTexture.colorSpace = THREE.SRGBColorSpace;
  screenTexture.minFilter = THREE.LinearFilter;
  screenTexture.magFilter = THREE.LinearFilter;
  let roomTelevision = null;
  let roomTelevisionFeaturesLoaded = false;
  let roomCup = null;
  let roomLaptop = null;
  let roomPhone = null;
  let roomPhoneModel = null;
  let roomLaptopHandler = null;
  let roomPhoneHandler = null;
  let televisionGlow = null;
  let roomScreenMaterial = null;
  let roomBaseScreenMap = null;
  let roomBaseScreenUvs = null;
  let roomDynamicScreenUvs = null;
  let activeRoomScreenProject = null;
  let activeRoomScreenEjected = true;
  let televisionGlowBaseIntensity = 1.6;
  let roomCassetteSelectHandler = null;
  let roomTelevisionHandler = null;
  let roomTelevisionActionHandler = null;
  let roomCupHandler = null;
  let roomReturnHandler = null;
  let roomProjectsHandler = null;
  const shelfTrophies = [];
  let hoveredTrophyName = null;
  let showcasedTrophyName = null;
  let showcaseOriginalState = null;
  let showcaseTransition = null;
  let showcaseDragState = null;
  let roomTrophySelectHandler = null;
  const showcaseTilt = { x: 0, y: 0 };
  const SHOWCASE_BASE_ROTATION_Y = -Math.PI + 0.35;
  const SHOWCASE_FRONT_SCALE = 1.15;
  const SHOWCASE_TRANSITION_DURATION = 500;

  function getShowcaseBaseRotationY(trophy) {
    const rotationYDegrees = trophy.userData.showcaseRotationYDegrees;
    return Number.isFinite(rotationYDegrees)
      ? THREE.MathUtils.degToRad(rotationYDegrees)
      : SHOWCASE_BASE_ROTATION_Y;
  }

  function getFittedShowcaseScale(trophy) {
    const isMobile = window.matchMedia?.("(max-width: 760px)")?.matches;
    const isCompactMobile = window.matchMedia?.("(max-width: 380px)")?.matches;
    const baseScale = isCompactMobile ? 1.35 : isMobile ? 1.65 : SHOWCASE_FRONT_SCALE;
    const originalPosition = trophy.position.clone();
    const originalRotation = trophy.rotation.clone();
    const originalScale = trophy.scale.clone();

    trophy.position.set(0, -0.24, 0);
    trophy.rotation.set(0, getShowcaseBaseRotationY(trophy), 0);
    trophy.scale.setScalar(baseScale);
    camera.updateMatrixWorld(true);
    trophy.updateMatrixWorld(true);

    const bounds = new THREE.Box3().setFromObject(trophy);
    if (bounds.isEmpty()) {
      trophy.position.copy(originalPosition);
      trophy.rotation.copy(originalRotation);
      trophy.scale.copy(originalScale);
      return new THREE.Vector3(baseScale, baseScale, baseScale);
    }

    const min = bounds.min;
    const max = bounds.max;
    let left = Infinity;
    let right = -Infinity;
    let bottom = Infinity;
    let top = -Infinity;
    for (const x of [min.x, max.x]) {
      for (const y of [min.y, max.y]) {
        for (const z of [min.z, max.z]) {
          const point = new THREE.Vector3(x, y, z).project(camera);
          left = Math.min(left, point.x);
          right = Math.max(right, point.x);
          bottom = Math.min(bottom, point.y);
          top = Math.max(top, point.y);
        }
      }
    }

    const panelBounds = document.querySelector("#trophyPanel .trophy-panel-inner")?.getBoundingClientRect();
    const safeLeft = -0.94;
    const safeRight = isMobile
      ? 0.94
      : Math.min(0.94, ((panelBounds?.left ?? window.innerWidth * 0.52) / window.innerWidth) * 2 - 1 - 0.05);
    const safeBottom = isMobile && panelBounds
      ? Math.max(-0.8, 1 - (panelBounds.top / window.innerHeight) * 2 + 0.06)
      : -0.94;
    const safeTop = 0.94;
    const centerX = (left + right) / 2;
    const centerY = (bottom + top) / 2;
    const fit = Math.max(0, Math.min(
      1,
      left < safeLeft ? (centerX - safeLeft) / Math.max(0.01, centerX - left) : 1,
      right > safeRight ? (safeRight - centerX) / Math.max(0.01, right - centerX) : 1,
      bottom < safeBottom ? (centerY - safeBottom) / Math.max(0.01, centerY - bottom) : 1,
      top > safeTop ? (safeTop - centerY) / Math.max(0.01, top - centerY) : 1
    ));

    trophy.position.copy(originalPosition);
    trophy.rotation.copy(originalRotation);
    trophy.scale.copy(originalScale);
    return new THREE.Vector3(baseScale * fit, baseScale * fit, baseScale * fit);
  }

  function updateTrophyShowcaseFit() {
    if (!showcasedTrophyName || showcaseTransition?.closing) return;
    const trophy = shelfTrophies.find((entry) => entry.name === showcasedTrophyName);
    if (!trophy) return;
    const fittedScale = getFittedShowcaseScale(trophy);
    if (showcaseTransition?.trophy === trophy) {
      showcaseTransition.toScale.copy(fittedScale);
    } else {
      trophy.scale.copy(fittedScale);
    }
  }

  // Fresnel/rim shader kept unused here on purpose removed: the hover
  // effect is now handled by the OutlinePass in the post-processing
  // pipeline above, which draws a single clean line around a trophy's
  // outer silhouette rather than tracing individual polygon edges.
  function registerShelfTrophy(trophy) {
    shelfTrophies.push(trophy);
  }

  // Pulls a trophy out of the shelf and re-parents it onto the
  // camera-attached anchor so it reads as "in the foreground", enlarged
  // and facing the viewer. Its original parent/transform is stored so
  // closeTrophyShowcase can put it back exactly where it was.
  function focusOnTrophyShowcase(name) {
    const trophy = shelfTrophies.find((entry) => entry.name === name);
    if (!trophy || showcasedTrophyName === name) return;
    if (showcasedTrophyName) closeTrophyShowcase();
    const showcaseBaseRotationY = getShowcaseBaseRotationY(trophy);
    showcaseOriginalState = {
      parent: trophy.parent,
      position: trophy.position.clone(),
      rotation: trophy.rotation.clone(),
      scale: trophy.scale.clone()
    };
    setHoveredTrophy(null);
    trophyShowcaseAnchor.attach(trophy);
    const fromPosition = trophy.position.clone();
    const fromQuaternion = trophy.quaternion.clone();
    const fromScale = trophy.scale.clone();
    showcaseTransition = {
      trophy,
      startedAt: performance.now(),
      duration: SHOWCASE_TRANSITION_DURATION,
      fromPosition,
      fromQuaternion,
      fromScale,
      toPosition: new THREE.Vector3(0, -0.24, 0),
      toRotation: new THREE.Euler(0, showcaseBaseRotationY, 0),
      toQuaternion: new THREE.Quaternion().setFromEuler(new THREE.Euler(0, showcaseBaseRotationY, 0)),
      toScale: getFittedShowcaseScale(trophy),
      closing: false
    };
    showcaseTilt.x = 0;
    showcaseTilt.y = 0;
    showcaseDragState = null;
    showcasedTrophyName = name;
  }

  function closeTrophyShowcase() {
    if (!showcasedTrophyName) return;
    const trophy = shelfTrophies.find((entry) => entry.name === showcasedTrophyName);
    if (!trophy || !showcaseOriginalState) {
      showcasedTrophyName = null;
      showcaseOriginalState = null;
      showcaseTransition = null;
      return;
    }
    showcaseOriginalState.parent.attach(trophy);
    const fromPosition = trophy.position.clone();
    const fromQuaternion = trophy.quaternion.clone();
    const fromScale = trophy.scale.clone();
    showcaseTransition = {
      trophy,
      startedAt: performance.now(),
      duration: SHOWCASE_TRANSITION_DURATION,
      fromPosition,
      fromScale,
      toPosition: showcaseOriginalState.position.clone(),
      fromQuaternion,
      toQuaternion: new THREE.Quaternion().setFromEuler(showcaseOriginalState.rotation),
      toScale: showcaseOriginalState.scale.clone(),
      closing: true
    };
  }

  function updateTrophyShowcaseTransition() {
    if (!showcaseTransition) return;
    const trophy = showcaseTransition.trophy;
    const elapsed = performance.now() - showcaseTransition.startedAt;
    const progress = THREE.MathUtils.clamp(elapsed / showcaseTransition.duration, 0, 1);
    const eased = 1 - Math.pow(1 - progress, 3);

    trophy.position.lerpVectors(showcaseTransition.fromPosition, showcaseTransition.toPosition, eased);
    trophy.quaternion.slerpQuaternions(showcaseTransition.fromQuaternion, showcaseTransition.toQuaternion, eased);
    trophy.scale.lerpVectors(showcaseTransition.fromScale, showcaseTransition.toScale, eased);

    if (progress >= 1) {
      if (showcaseTransition.closing) {
        trophy.position.copy(showcaseOriginalState.position);
        trophy.rotation.copy(showcaseOriginalState.rotation);
        trophy.scale.copy(showcaseOriginalState.scale);
        showcasedTrophyName = null;
        showcaseOriginalState = null;
      } else {
        trophy.position.copy(showcaseTransition.toPosition);
        trophy.rotation.copy(showcaseTransition.toRotation);
        trophy.scale.copy(showcaseTransition.toScale);
      }
      showcaseTransition = null;
    }
  }

  // The showcased trophy rests in a subtle idle motion when untouched, but
  // a drag interaction takes over so users can freely rotate it by hand.
  function updateTrophyShowcaseTilt() {
    if (!showcasedTrophyName || showcaseTransition) return;
    const trophy = shelfTrophies.find((entry) => entry.name === showcasedTrophyName);
    if (!trophy) return;
    const showcaseBaseRotationY = getShowcaseBaseRotationY(trophy);

    if (showcaseDragState) {
      trophy.rotation.x = showcaseTilt.x;
      trophy.rotation.y = showcaseBaseRotationY + showcaseTilt.y;
      trophy.rotation.z = 0;
      return;
    }

    const time = performance.now() * 0.0012;
    const idleX = Math.sin(time) * 0.12;
    const idleY = Math.cos(time * 1.4) * 0.18;
    showcaseTilt.x += (idleX - showcaseTilt.x) * 0.04;
    showcaseTilt.y += (idleY - showcaseTilt.y) * 0.04;
    trophy.rotation.x = showcaseTilt.x;
    trophy.rotation.y = showcaseBaseRotationY + showcaseTilt.y;
    trophy.rotation.z = 0;
  }

  function setHoveredTrophy(name) {
    if (hoveredTrophyName === name && name) return;
    hoveredTrophyName = name;
    const trophy = name ? shelfTrophies.find((entry) => entry.name === name) : null;
    outlinePass.selectedObjects = trophy ? [trophy] : [];
  }
  let cameraTransition = null;
  let introTransitionPending = false;
  let activeInteractionCameraIndex = 2;
  let projectsFocusReached = false;
  let projectsFocusHandler = null;
  let projectsFocusRequested = false;
  let aboutPhotoWasVisible = false;
  let aboutPhotoRevealStartedAt = 0;

  function notifyProjectsFocusReached() {
    if (projectsFocusReached) return;
    projectsFocusReached = true;
    projectsFocusHandler?.();
  }
  let actionPixelData = null;
  let roomActionTexture = null;
  const roomActionUniforms = {
    actionMap: { value: null },
    hoverUv: { value: new THREE.Vector2() },
    hasHoveredAction: { value: 0 }
  };
  const roomCrtUniforms = {
    time: { value: 0 },
    active: { value: 0 }
  };

  function activateRoomTelevisionFeatures() {
    if (roomTelevisionFeaturesLoaded || !roomTelevision) return;
    roomTelevisionFeaturesLoaded = true;
    roomActionTexture = loadSharedTexture("assets/textures/television_actions.png", { colorSpace: THREE.NoColorSpace });
    roomActionUniforms.actionMap.value = roomActionTexture;
    loadSharedPixelData("assets/textures/television_actions.png").then((imageData) => {
      actionPixelData = imageData;
    });
    const screenMesh = roomTelevision.getObjectByName("screen");
    if (screenMesh && roomScreenMaterial) {
      roomScreenMaterial.map = screenTexture;
      roomScreenMaterial.emissive = new THREE.Color(0x16221e);
      roomScreenMaterial.emissiveMap = screenTexture;
      roomScreenMaterial.emissiveIntensity = 0.78;
      roomScreenMaterial.needsUpdate = true;
    }
    drawRoomScreen(projects[0] || { title: "SIGNAL", meta: "READY", description: "" }, true);
  }
  let lastLightingUpdate = -1;
  let aboutPhotoLabel = null;
  let aboutPhotoReturnLabel = null;
  let aboutSlamWallInfo = null;
  let aboutPhotoGroup = null;
  let aboutPhotoLabelCharacterCount = -1;
  let aboutPhotoLayoutInitialized = false;
  const windowColor = new THREE.Color();
  const ambientSkyColor = new THREE.Color();
  const ambientGroundColor = new THREE.Color();
  const nightWindowColor = new THREE.Color(0x7598cf);
  const dayWindowColor = new THREE.Color(0xffe5bc);
  const nightAmbientColor = new THREE.Color(0x4d6f9c);
  const dayAmbientColor = new THREE.Color(0xb8d4cc);
  const nightGroundColor = new THREE.Color(0x263653);
  const dayGroundColor = new THREE.Color(0x302d28);
  const roomCassettes = [];
  const cassetteStates = new Map();
  const cassetteReturnAnimations = new Map();
  let cassetteDragState = null;
  let suppressCassetteClick = false;
  const editor = {
    active: false,
    cameraMode: false,
    pointerLockUnavailable: false,
    selected: null,
    dragging: false,
    pointer: new THREE.Vector2(),
    raycaster: new THREE.Raycaster(),
    floor: new THREE.Plane(new THREE.Vector3(0, 1, 0), 0),
    hitPoint: new THREE.Vector3(),
    dragStartPoint: new THREE.Vector3(),
    objectStartPosition: new THREE.Vector3(),
    cameraPosition: new THREE.Vector3(),
    cameraQuaternion: new THREE.Quaternion()
    ,keys: new Set(), yaw: 0, pitch: 0, speed: 4.5
  };

  function getObjectScaleValue(object) {
    if (!object || !object.scale) return 1;
    const scaleValues = [object.scale.x, object.scale.y, object.scale.z].filter((value) => Number.isFinite(value));
    if (!scaleValues.length) return 1;
    const averageScale = scaleValues.reduce((sum, value) => sum + value, 0) / scaleValues.length;
    return Number.isFinite(averageScale) ? averageScale : 1;
  }

  function applyConfiguredPosition(id, object) {
    const config = configuredPositions[id];
    if (!config || !object) return;
    object.position.set(config.position.x, config.position.y, config.position.z);
    object.rotation.y = THREE.MathUtils.degToRad(config.rotationY || 0);
    const nextScale = Number.isFinite(config.scale) ? config.scale : getObjectScaleValue(object);
    if (nextScale > 0) object.scale.setScalar(nextScale);
  }

  function getLocalPointFromWorld(object, worldPoint) {
    if (!object || !worldPoint) return worldPoint.clone();
    if (!object.parent) return worldPoint.clone();
    object.parent.updateMatrixWorld(true);
    return worldPoint.clone().applyMatrix4(new THREE.Matrix4().copy(object.parent.matrixWorld).invert());
  }

  function getStoredPositions() {
    try {
      return JSON.parse(localStorage.getItem(POSITION_STORAGE_KEY) || "null");
    } catch {
      return null;
    }
  }

  function getStoredCameraPositions() {
    try {
      const value = localStorage.getItem(CAMERA_STORAGE_KEY);
      if (!value) return null;
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function loadConfiguredPositions() {
    const storedPositions = getStoredPositions();
    const storedLayoutVersion = Number(storedPositions?.layoutVersion ?? 0);
    let jsonConfiguration = null;
    let jsonCameraConfiguration = null;
    // Les deux requêtes partent ensemble (avant : la seconde attendait la fin de la première).
    const cameraRequest = fetch(CAMERA_FILE_PATH).then((response) => (response.ok ? response.json() : null)).catch(() => null);
    try {
      const response = await fetch("assets/datas/positions.json", { cache: "no-store" });
      if (response.ok) jsonConfiguration = await response.json();
    } catch { jsonConfiguration = null; }
    configuredPositions = jsonConfiguration || storedPositions || {};
    jsonCameraConfiguration = await cameraRequest;
    configuredCameraPositions = Array.isArray(jsonCameraConfiguration?.cameraPositions)
      ? jsonCameraConfiguration.cameraPositions
      : Array.isArray(jsonConfiguration?.cameraPositions)
        ? jsonConfiguration.cameraPositions
        : Array.isArray(storedPositions?.cameraPositions)
          ? storedPositions.cameraPositions
          : [];
    localStorage.removeItem(CAMERA_STORAGE_KEY);
    configuredPositions.layoutVersion = ROOM_LAYOUT_VERSION;
    configuredPositions.cameraPositions = configuredCameraPositions;
    const storedTelevisionPosition = configuredPositions.television?.position;
    if (jsonConfiguration?.television && storedTelevisionPosition && (Math.abs(storedTelevisionPosition.x) > 18 || Math.abs(storedTelevisionPosition.y) > 10 || Math.abs(storedTelevisionPosition.z) > 18)) {
      configuredPositions.television = jsonConfiguration.television;
    }
    refreshCameraPositionSelect();
    presentationCameraPose = configuredCameraPositions[2] || presentationCamera;
    mainCameraPose = presentationCameraPose;
    activeInteractionCameraIndex = 2;
    camera.position.set(presentationCameraPose.position.x, presentationCameraPose.position.y, presentationCameraPose.position.z);
    editor.pitch = presentationCameraPose.rotation.x;
    editor.yaw = presentationCameraPose.rotation.y;
    applyCameraRotation();
    getEditorObjects().forEach((entry) => applyConfiguredPosition(entry.id, entry.object));
    markShadowsDirty();
    if (projectsFocusRequested) focusOnProjects();
  }

  function getCameraPositionLabel(index) {
    const customLabels = {
      2: "Caméra 3 — Vue principale",
      3: "Caméra 4 — Vue salon",
      4: "Caméra 5 — Vue Projets",
      5: "Caméra 6 — Vue Compétences",
      9: "Caméra 10 — Vue Contact"
    };
    return customLabels[index] ?? null;
  }

  function refreshCameraPositionSelect() {
    const select = document.querySelector("#editor-camera-position");
    if (!select) return;
    const cameraIndexes = configuredCameraPositions
      .map((position, index) => position ? index : null)
      .filter((index) => index !== null);
    const options = cameraIndexes
      .map((index) => `<option value="${index}">${getCameraPositionLabel(index) || `Caméra ${index + 1} — Position enregistrée`}</option>`)
      .join("");
    select.innerHTML = `<option value="">Position enregistrée...</option>${options}`;
  }

  function applyCameraRotation() {
    camera.rotation.order = "YXZ";
    camera.rotation.y = editor.yaw;
    camera.rotation.x = editor.pitch;
    camera.rotation.z = 0;
  }

  function toggleCameraMode(forceState) {
    const nextState = typeof forceState === "boolean" ? forceState : !editor.cameraMode;
    editor.cameraMode = nextState;
    document.body.classList.toggle("is-camera-mode", nextState);
    if (nextState) {
      editor.pointerLockUnavailable = false;
      const lockRequest = renderer.domElement.requestPointerLock?.();
      lockRequest?.catch(() => { editor.pointerLockUnavailable = true; });
    } else if (document.pointerLockElement === renderer.domElement) {
      editor.pointerLockUnavailable = false;
      document.exitPointerLock?.();
    }
  }

  async function persistCameraPositions() {
    try {
      const response = await fetch(CAMERA_FILE_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cameraPositions: configuredCameraPositions }, null, 2)
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      localStorage.removeItem(CAMERA_STORAGE_KEY);
    } catch (error) {
      console.error("Impossible d'enregistrer camera.json.", error);
    }
  }

  function saveCameraPosition() {
    configuredCameraPositions.push({
      position: { x: Number(camera.position.x.toFixed(3)), y: Number(camera.position.y.toFixed(3)), z: Number(camera.position.z.toFixed(3)) },
      rotation: { x: Number(editor.pitch.toFixed(4)), y: Number(editor.yaw.toFixed(4)) }
    });
    configuredPositions.cameraPositions = configuredCameraPositions;
    persistCameraPositions();
    localStorage.setItem(POSITION_STORAGE_KEY, JSON.stringify(configuredPositions));
    refreshCameraPositionSelect();
    const select = document.querySelector("#editor-camera-position");
    if (select) select.value = String(configuredCameraPositions.length - 1);
  }

  function overwriteCameraPosition() {
    const select = document.querySelector("#editor-camera-position");
    if (!select) return;
    const selectedValue = select.value;
    const index = Number(selectedValue);
    if (!selectedValue || !Number.isInteger(index) || !configuredCameraPositions[index]) {
      saveCameraPosition();
      const status = document.querySelector("#roomEditorStatus");
      if (status) status.textContent = "Nouvelle position caméra enregistrée.";
      return;
    }
    configuredCameraPositions[index] = {
      position: { x: Number(camera.position.x.toFixed(3)), y: Number(camera.position.y.toFixed(3)), z: Number(camera.position.z.toFixed(3)) },
      rotation: { x: Number(editor.pitch.toFixed(4)), y: Number(editor.yaw.toFixed(4)) }
    };
    configuredPositions.cameraPositions = configuredCameraPositions;
    persistCameraPositions();
    localStorage.setItem(POSITION_STORAGE_KEY, JSON.stringify(configuredPositions));
    const status = document.querySelector("#roomEditorStatus");
    if (status) status.textContent = "Position caméra remplacée et enregistrée.";
  }

  function applySavedCameraPosition(index) {
    const saved = configuredCameraPositions[Number(index)];
    if (!saved) return;
    camera.position.set(saved.position.x, saved.position.y, saved.position.z);
    editor.pitch = saved.rotation.x;
    editor.yaw = saved.rotation.y;
    applyCameraRotation();
  }

  function focusOnProjects() {
    projectsFocusRequested = true;
    const target = configuredCameraPositions[3];
    if (!target || editor.active) return;
    activeInteractionCameraIndex = 3;
    focusCameraPose(target);
  }

  function focusCameraPose(target, onComplete = null, duration = 1300) {
    if (!target || editor.active) return;
    outlinePass.selectedObjects = [];
    cameraTransition = {
      startedAt: performance.now(),
      duration,
      fromPosition: camera.position.clone(),
      fromPitch: editor.pitch,
      fromYaw: editor.yaw,
      // Pre-allocate the target Vector3 once, here, instead of inside the
      // render loop. Building a `new THREE.Vector3(...)` on every single
      // animation frame for the ~1300ms of the transition is the one
      // allocation pattern unique to this camera pan (nothing else in the
      // idle render loop allocates per frame like this), and the resulting
      // GC pressure is exactly the kind of thing that reads as invisible on
      // a static scene but shows up as a visible stutter mid-pan.
      toPosition: new THREE.Vector3(target.position.x, target.position.y, target.position.z),
      target,
      onComplete
    };
  }

  function focusOnInitialView(onComplete = null, duration = 1300) {
    projectsFocusRequested = false;
    activeInteractionCameraIndex = 2;
    focusCameraPose(mainCameraPose || presentationCameraPose || presentationCamera, onComplete, duration);
  }

  function startIntroTransition() {
    const introCamera = configuredCameraPositions[1];
    if (!introCamera || editor.active) {
      focusOnInitialView();
      return;
    }
    activeInteractionCameraIndex = 1;
    camera.position.set(introCamera.position.x, introCamera.position.y, introCamera.position.z);
    editor.pitch = introCamera.rotation.x;
    editor.yaw = introCamera.rotation.y;
    applyCameraRotation();
    introTransitionPending = false;
    focusOnInitialView();
  }

  function focusOnAchievements() {
    projectsFocusRequested = false;
    activeInteractionCameraIndex = 4;
    focusCameraPose(configuredCameraPositions[4]);
  }

  function focusOnCameraIndex(index, onComplete = null) {
    const target = configuredCameraPositions[Number(index)];
    if (!target || editor.active) return;
    projectsFocusRequested = false;
    activeInteractionCameraIndex = Number(index);
    focusCameraPose(target, onComplete);
  }

  function applyPresentationCamera() {
    if (!presentationCameraPose) return;
    camera.position.set(presentationCameraPose.position.x, presentationCameraPose.position.y, presentationCameraPose.position.z);
    editor.pitch = presentationCameraPose.rotation.x;
    editor.yaw = presentationCameraPose.rotation.y;
    applyCameraRotation();
  }

  function saveEditorPositions() {
    markShadowsDirty();
    const positions = { ...configuredPositions };
    getEditorObjects().forEach(({ id, object }) => {
      positions[id] = {
        position: {
          x: Number(object.position.x.toFixed(3)),
          y: Number(object.position.y.toFixed(3)),
          z: Number(object.position.z.toFixed(3))
        },
        rotationY: Number(THREE.MathUtils.radToDeg(object.rotation.y).toFixed(2)),
        scale: Number(getObjectScaleValue(object).toFixed(3))
      };
    });
    configuredPositions = positions;
  }

  async function validateEditorPositions() {
    const button = document.querySelector("#roomEditorSave");
    const status = document.querySelector("#roomEditorStatus");
    if (button) button.disabled = true;
    if (status) status.textContent = "ÉCRITURE...";
    try {
      const response = await fetch("assets/datas/positions.json", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(configuredPositions, null, 2)
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      localStorage.removeItem(POSITION_STORAGE_KEY);
      if (status) status.textContent = "POSITIONS VALIDÉES";
    } catch (error) {
      console.error("Impossible d'enregistrer positions.json.", error);
      if (status) status.textContent = "ERREUR D'ÉCRITURE";
    } finally {
      if (button) button.disabled = false;
    }
  }

  function drawRoomScreen(project, isEjected = false) {
    activeRoomScreenProject = project;
    activeRoomScreenEjected = isEjected;
    roomCrtUniforms.active.value = isEjected ? 0 : 1;
    const screenMesh = roomTelevision?.getObjectByName("screen");
    if (screenMesh && roomScreenMaterial && roomBaseScreenMap && roomBaseScreenUvs && roomDynamicScreenUvs) {
      screenMesh.geometry.setAttribute("uv", isEjected ? roomBaseScreenUvs : roomDynamicScreenUvs);
      roomScreenMaterial.map = isEjected ? roomBaseScreenMap : screenTexture;
      roomScreenMaterial.emissiveMap = isEjected ? null : screenTexture;
      roomScreenMaterial.emissiveIntensity = isEjected ? 0 : 0.78;
      roomScreenMaterial.needsUpdate = true;
    }
    if (isEjected) return;
    const screenScale = Math.min(1, Math.max(0.72, Math.min(container.clientWidth / 960, container.clientHeight / 540)));
    drawProjectScreen(screenCanvas, project, Math.max(0, projects.indexOf(project)), isEjected, screenScale);
    screenTexture.needsUpdate = true;
    televisionGlowBaseIntensity = isEjected ? 1.6 : 4.4;
    if (televisionGlow) televisionGlow.intensity = televisionGlowBaseIntensity;
  }

  function updateDynamicLighting(time) {
    roomCrtUniforms.time.value = time * 0.001;
    const hour = getRoomHour();
    const sunrise = 6.5;
    const sunset = 21.5;
    const daylight = THREE.MathUtils.clamp(Math.sin(((hour - sunrise) / (sunset - sunrise)) * Math.PI), 0, 1);
    const lightingMinute = Math.floor(hour * 60);
    const shouldUpdateWindowLighting = lightingMinute !== lastLightingUpdate;
    if (shouldUpdateWindowLighting) lastLightingUpdate = lightingMinute;
    windowColor.lerpColors(nightWindowColor, dayWindowColor, daylight);
    const windowEnergy = 0.08 + daylight * 0.55;

    if (shouldUpdateWindowLighting) {
      windowLights.forEach((light, index) => {
        light.color.copy(windowColor);
        light.intensity = windowEnergy * (index === 0 ? 0.72 : 0.96) * (qualityProfile.lowPower ? 0.7 : 1);
      });
      ambientSkyColor.lerpColors(nightAmbientColor, dayAmbientColor, daylight);
      ambientGroundColor.lerpColors(nightGroundColor, dayGroundColor, daylight);
      ambientLight.color.copy(ambientSkyColor);
      ambientLight.groundColor.copy(ambientGroundColor);
      ambientLight.intensity = sunlight.enabled
        ? sunlight.config.hemiNight + daylight * (sunlight.config.hemiDay - sunlight.config.hemiNight)
        : (0.9 + daylight * 1.2) * (qualityProfile.lowPower ? 0.8 : 1);
      sunlight.update(hour);
    }
    ceilingLight.intensity = sunlight.enabled
      ? sunlight.config.lampDay + (1 - daylight) * (sunlight.config.lampNight - sunlight.config.lampDay)
      : 16 + (1 - daylight) * 15;

    if (televisionGlow) {
      const flicker = 0.96 + Math.sin(time * 0.028) * 0.025 + Math.sin(time * 0.11) * 0.012;
      televisionGlow.intensity = televisionGlowBaseIntensity * flicker;
      televisionGlow.color.set(daylight < 0.22 ? 0xffbd73 : 0xffa85c);
    }
    if (roomScreenMaterial) {
      roomScreenMaterial.emissiveIntensity = televisionGlowBaseIntensity * (0.58 + daylight * 0.12);
    }
  }

  function isRoomAction(uv, red, green, blue) {
    if (!actionPixelData || !uv) return false;
    const centerX = Math.min(actionPixelData.width - 1, Math.max(0, Math.floor(uv.x * actionPixelData.width)));
    const centerY = Math.min(actionPixelData.height - 1, Math.max(0, Math.floor((1 - uv.y) * actionPixelData.height)));
    for (let y = centerY - 1; y <= centerY + 1; y += 1) {
      for (let x = centerX - 1; x <= centerX + 1; x += 1) {
        if (x < 0 || y < 0 || x >= actionPixelData.width || y >= actionPixelData.height) continue;
        const offset = (y * actionPixelData.width + x) * 4;
        if (Math.abs(actionPixelData.data[offset] - red) < 35 && Math.abs(actionPixelData.data[offset + 1] - green) < 35 && Math.abs(actionPixelData.data[offset + 2] - blue) < 35) return true;
      }
    }
    return false;
  }

  function addRoomActionHighlight(material) {
    material.onBeforeCompile = (shader) => {
      shader.uniforms.actionMap = roomActionUniforms.actionMap;
      shader.uniforms.hoverUv = roomActionUniforms.hoverUv;
      shader.uniforms.hasHoveredAction = roomActionUniforms.hasHoveredAction;
      shader.vertexShader = shader.vertexShader.replace(
        "#include <uv_pars_vertex>",
        "#include <uv_pars_vertex>\nvarying vec2 roomActionUv;"
      ).replace(
        "#include <uv_vertex>",
        "#include <uv_vertex>\nroomActionUv = uv1;"
      );
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <map_pars_fragment>",
        "#include <map_pars_fragment>\nuniform sampler2D actionMap;\nuniform vec2 hoverUv;\nuniform float hasHoveredAction;\nvarying vec2 roomActionUv;"
      ).replace(
        "#include <map_fragment>",
        `#include <map_fragment>
          vec3 roomActionPixel = texture2D(actionMap, roomActionUv).rgb;
          vec3 roomHoveredPixel = texture2D(actionMap, hoverUv).rgb;
          float roomRed = step(distance(roomActionPixel, vec3(1.0, 0.0, 0.0)), 0.08);
          float roomBlue = step(distance(roomActionPixel, vec3(0.0, 0.0, 1.0)), 0.08);
          float roomHoveredRed = step(distance(roomHoveredPixel, vec3(1.0, 0.0, 0.0)), 0.08);
          float roomHoveredBlue = step(distance(roomHoveredPixel, vec3(0.0, 0.0, 1.0)), 0.08);
          float roomHighlight = hasHoveredAction * (roomHoveredRed * roomRed + roomHoveredBlue * roomBlue);
          diffuseColor.rgb += vec3(1.0, 0.3, 0.06) * roomHighlight * 1.4;
        `
      );
    };
    material.customProgramCacheKey = () => "room-television-action-highlight-v1";
  }

  function addRoomCrtEffect(material) {
    material.onBeforeCompile = (shader) => {
      shader.uniforms.roomCrtTime = roomCrtUniforms.time;
      shader.uniforms.roomCrtActive = roomCrtUniforms.active;
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <map_pars_fragment>",
        "#include <map_pars_fragment>\nuniform float roomCrtTime;\nuniform float roomCrtActive;"
      ).replace(
        "#include <opaque_fragment>",
        `#include <opaque_fragment>
          float roomCrtScanline = 0.9 + 0.1 * sin(vMapUv.y * 565.0 + roomCrtTime * 2.4);
          float roomCrtDistance = length((vMapUv - vec2(0.5)) * vec2(1.0, 0.72));
          float roomCrtVignette = 1.0 - 0.28 * smoothstep(0.28, 0.72, roomCrtDistance);
          float roomCrtFlicker = 0.99 + 0.01 * sin(roomCrtTime * 3.7);
          float roomCrtRoll = 1.0 - smoothstep(0.0, 0.035, abs(fract(vMapUv.y + roomCrtTime * 0.08) - 0.5));
          float roomCrtEffect = roomCrtScanline * roomCrtVignette * roomCrtFlicker + roomCrtRoll * 0.035;
          gl_FragColor.rgb = mix(gl_FragColor.rgb, gl_FragColor.rgb * roomCrtEffect, roomCrtActive);`
      );
    };
    material.customProgramCacheKey = () => "room-television-crt-v1";
  }

  function createStickyNote({ title, lines = [], color = "#f6e27a", textColor = "#2c2415", width = 0.46, height = 0.46, interactionType = null, actionUrl = null, iconPath = null } = {}) {
    const canvasSize = 256;
    const canvas = document.createElement("canvas");
    canvas.width = canvasSize;
    canvas.height = canvasSize;
    const context = canvas.getContext("2d");

    const safeWidth = canvasSize * 0.78;
    const wrapText = (text, maxWidth) => {
      if (!text) return [];
      const words = `${text}`.trim().split(/\s+/);
      if (!words.length) return [];
      const wrapped = [];
      let current = words[0];

      for (let index = 1; index < words.length; index += 1) {
        const candidate = `${current} ${words[index]}`;
        if (context.measureText(candidate).width <= maxWidth) {
          current = candidate;
        } else {
          wrapped.push(current);
          current = words[index];
        }
      }
      wrapped.push(current);
      return wrapped;
    };

    const fitText = (text, minSize, maxSize, maxWidth) => {
      let size = maxSize;
      while (size >= minSize) {
        context.font = `700 ${size}px 'Space Grotesk', sans-serif`;
        if (context.measureText(text).width <= maxWidth) return size;
        size -= 2;
      }
      return minSize;
    };

    const fitBodyText = (text, maxWidth) => {
      let size = 28;
      while (size >= 18) {
        context.font = `500 ${size}px 'DM Mono', monospace`;
        const wrapped = wrapText(text, maxWidth);
        let totalWidth = 0;
        wrapped.forEach((segment) => {
          totalWidth = Math.max(totalWidth, context.measureText(segment).width);
        });
        if (totalWidth <= maxWidth) return { size, lines: wrapped };
        size -= 2;
      }
      return { size: 18, lines: wrapText(text, maxWidth).slice(0, 2) };
    };

    const paintNote = () => {
      context.clearRect(0, 0, canvasSize, canvasSize);
      context.fillStyle = color;
      context.fillRect(0, 0, canvasSize, canvasSize);
      context.strokeStyle = "rgba(0, 0, 0, 0.1)";
      context.lineWidth = 5;
      context.strokeRect(2.5, 2.5, canvasSize - 5, canvasSize - 5);

      context.fillStyle = textColor;
      context.textAlign = "center";
      context.textBaseline = "middle";

      const titleSize = fitText(title, 22, 48, safeWidth);
      context.font = `700 ${titleSize}px 'Space Grotesk', sans-serif`;
      context.lineWidth = Math.max(3, titleSize * 0.12);
      context.strokeStyle = "#000000";
      context.fillStyle = "#ffffff";
      context.strokeText(title, canvasSize / 2, 86);
      context.fillText(title, canvasSize / 2, 86);

      const bodyLines = lines.flatMap((line) => fitBodyText(line, safeWidth).lines);
      const bodyFontSize = Math.min(28, Math.max(18, Math.round((34 - Math.max(0, bodyLines.length - 2) * 4))));
      context.font = `500 ${bodyFontSize}px 'DM Mono', monospace`;
      context.fillStyle = "#000000";
      context.lineWidth = 0;

      bodyLines.forEach((line, index) => {
        const y = 120 + index * 32;
        context.fillText(line, canvasSize / 2, y);
      });

      if (iconPath) {
        const icon = new Image();
        icon.onload = () => {
          const iconSize = 46;
          const padding = 14;
          context.save();
          context.globalAlpha = 0.98;
          context.drawImage(icon, canvasSize - iconSize - padding, padding, iconSize, iconSize);
          context.restore();
          texture.needsUpdate = true;
        };
        icon.src = iconPath;
      }
    };

    paintNote();

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.minFilter = THREE.NearestFilter;
    texture.magFilter = THREE.NearestFilter;

    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(width, height),
      new THREE.MeshStandardMaterial({ map: texture, roughness: 0.88, metalness: 0 })
    );

    if (interactionType) {
      mesh.userData.interactionType = interactionType;
    }
    if (actionUrl) {
      mesh.userData.actionUrl = actionUrl;
    }

    return mesh;
  }

  // Post-it « Crédits » : un par section du Bloc-notes (titre sur 1-2 lignes + texte), même style que les autres notes.
  function createInfoNote(title, body, { color = "#f7dd66", size = 0.6 } = {}) {
    const canvasSize = 384;
    const canvas = document.createElement("canvas");
    canvas.width = canvasSize;
    canvas.height = canvasSize;
    const context = canvas.getContext("2d");
    const padding = 30;
    const maxTextWidth = canvasSize - padding * 2;

    const wrap = (value, maxWidth) => {
      const words = `${value}`.split(/\s+/).filter(Boolean);
      const wrapped = [];
      let current = "";
      words.forEach((word) => {
        const candidate = current ? `${current} ${word}` : word;
        if (current && context.measureText(candidate).width > maxWidth) {
          wrapped.push(current);
          current = word;
        } else {
          current = candidate;
        }
      });
      if (current) wrapped.push(current);
      return wrapped;
    };

    const paint = () => {
      context.clearRect(0, 0, canvasSize, canvasSize);
      context.fillStyle = color;
      context.fillRect(0, 0, canvasSize, canvasSize);
      context.strokeStyle = "rgba(0, 0, 0, 0.1)";
      context.lineWidth = 8;
      context.strokeRect(4, 4, canvasSize - 8, canvasSize - 8);

      // Titre : la plus grande taille qui tient sur 2 lignes maximum.
      let titleSize = 40;
      let titleLines = [];
      for (; titleSize >= 20; titleSize -= 2) {
        context.font = `700 ${titleSize}px 'Space Grotesk', sans-serif`;
        titleLines = wrap(title, maxTextWidth);
        if (titleLines.length <= 2 && titleLines.every((line) => context.measureText(line).width <= maxTextWidth)) break;
      }
      titleSize = Math.max(titleSize, 20);
      const titleStep = titleSize * 1.12;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.font = `700 ${titleSize}px 'Space Grotesk', sans-serif`;
      context.lineJoin = "round";
      context.lineWidth = Math.max(3, titleSize * 0.12);
      context.strokeStyle = "#000000";
      context.fillStyle = "#ffffff";
      titleLines.forEach((line, index) => {
        const y = padding + titleSize * 0.6 + index * titleStep;
        context.strokeText(line, canvasSize / 2, y);
        context.fillText(line, canvasSize / 2, y);
      });
      const titleBottom = padding + titleSize * 0.6 + (titleLines.length - 1) * titleStep + titleSize * 0.6;

      // Texte : la plus grande taille qui tient dans la place restante.
      let bodySize = 26;
      let bodyLines = [];
      for (; bodySize >= 15; bodySize -= 1) {
        context.font = `500 ${bodySize}px 'DM Mono', monospace`;
        bodyLines = wrap(body, maxTextWidth);
        if (titleBottom + 22 + bodyLines.length * bodySize * 1.3 <= canvasSize - padding + 6) break;
      }
      bodySize = Math.max(bodySize, 15);
      context.font = `500 ${bodySize}px 'DM Mono', monospace`;
      context.fillStyle = "#000000";
      bodyLines.forEach((line, index) => {
        context.fillText(line, canvasSize / 2, titleBottom + 22 + bodySize * 0.65 + index * bodySize * 1.3);
      });
    };

    paint();
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    // Les polices Google ne sont parfois pas encore prêtes au premier dessin : on redessine quand elles le sont.
    if (document.fonts?.load) {
      Promise.all(["700 40px 'Space Grotesk'", "500 24px 'DM Mono'"].map((font) => document.fonts.load(font)))
        .then(() => {
          paint();
          texture.needsUpdate = true;
        })
        .catch(() => {});
    }

    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(size, size),
      new THREE.MeshStandardMaterial({ map: texture, roughness: 0.88, metalness: 0 })
    );
    mesh.name = "credits-note";
    return mesh;
  }

  function addCorkBoard(scene) {
    const boardTexture = loadSharedTexture("assets/textures/board.png");
    boardTexture.colorSpace = THREE.SRGBColorSpace;
    boardTexture.magFilter = THREE.NearestFilter;
    boardTexture.minFilter = THREE.NearestFilter;

    const boardGroup = furnitureGroup(scene, "cork-board", "Tableau en liège");
    const frame = new THREE.Mesh(
      new THREE.BoxGeometry(3.05, 1.85, 0.12),
      material(0x5c4b3e, 0.7)
    );
    frame.position.set(9.75, 4.15, -5.8);
    boardGroup.add(frame);

    const cork = new THREE.Mesh(
      new THREE.PlaneGeometry(2.77, 1.53),
      new THREE.MeshStandardMaterial({ map: boardTexture, roughness: 0.95, metalness: 0.04, side: THREE.DoubleSide })
    );
    cork.position.set(9.75, 4.15, -5.7);
    cork.rotation.y = 0;
    boardGroup.add(cork);

    const pin = new THREE.Mesh(
      new THREE.CylinderGeometry(0.045, 0.045, 0.08, 12),
      material(0x8e7d66, 0.35)
    );
    pin.position.set(9.75, 4.99, -5.66);
    pin.rotation.x = Math.PI / 2;
    boardGroup.add(pin);

    // Contact and navigation notes pinned to the cork board. Placed with
    // the same absolute-style local coordinates
    // as frame/cork/pin above, so the centerFurniturePivot() call below
    // picks them up and re-centers them along with everything else.
    const pinGeometry = new THREE.CylinderGeometry(0.032, 0.032, 0.06, 10);
    const pinMaterial = material(0x8e7d66, 0.35);
    const stickyNotes = [
      { title: "MENTIONS LÉGALES", lines: ["Portfolio", "personnel"], color: "#f2c6a0", x: 9.75, y: 3.86, z: -5.665, rotationZ: -0.08 },
      { title: "Retour", lines: [], color: "#d9534f", textColor: "#ffffff", x: 10.38, y: 3.74, z: -5.665, rotationZ: 0.12, interactionType: "return", iconPath: "assets/textures/icons/case.png" }
    ];
    stickyNotes.forEach(({ title, lines, color, textColor, x, y, z, rotationZ, interactionType, actionUrl, iconPath }) => {
      const note = createStickyNote({ title, lines, color, textColor, interactionType, actionUrl, iconPath });
      note.position.set(x, y, z);
      note.rotation.z = rotationZ;
      boardGroup.add(note);

      const stickyPin = new THREE.Mesh(pinGeometry, pinMaterial);
      stickyPin.position.set(x, y + 0.17, z + 0.006);
      stickyPin.rotation.x = Math.PI / 2;
      if (interactionType) {
        stickyPin.userData.interactionType = interactionType;
        stickyPin.userData.actionUrl = actionUrl;
      }
      boardGroup.add(stickyPin);
    });

    // Post-it « Crédits » : une note par section du Bloc-notes du Bureau (la première ligne de chaque bloc
    // est le titre). Ajoutés avant centerFurniturePivot() pour être recentrés avec le reste du panneau.
    const creditsSections = creditsText
      .split(/\r?\n\s*\r?\n/)
      .map((block) => block.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))
      .filter((lines) => lines.length)
      .slice(1) // le 1er bloc est le titre général du Bloc-notes
      .map(([heading, ...body]) => ({ heading, body: body.join(" ") }));
    const creditsNoteSize = 0.6;
    const creditsColors = ["#f7dd66", "#a9dcb8", "#a9cdf0", "#f2b8c6"];
    const creditsTilts = [-0.05, 0.03, -0.025, 0.04];
    const creditsSpacing = creditsSections.length > 1 ? Math.min(0.9, (2.4 - creditsNoteSize) / (creditsSections.length - 1)) : 0;
    creditsSections.forEach(({ heading, body }, index) => {
      const x = 9.75 + (index - (creditsSections.length - 1) / 2) * creditsSpacing;
      const y = 4.52;
      const note = createInfoNote(heading, body, { color: creditsColors[index % creditsColors.length], size: creditsNoteSize });
      note.position.set(x, y, -5.665);
      note.rotation.z = creditsTilts[index % creditsTilts.length];
      boardGroup.add(note);
      const creditsPin = new THREE.Mesh(pinGeometry, pinMaterial);
      creditsPin.position.set(x, y + creditsNoteSize / 2 - 0.06, -5.659);
      creditsPin.rotation.x = Math.PI / 2;
      boardGroup.add(creditsPin);
    });

    // Without this, boardGroup's own origin stays at world (0,0,0) while its
    // children sit ~9.75/4.15/-5.8 away from it - so scaling or rotating the
    // group (via the live editor or positions.json) swings the whole board
    // around that distant, empty point instead of spinning in place.
    centerFurniturePivot(boardGroup);

    // addCorkBoard() runs after the getEditorObjects().forEach(...
    // applyConfiguredPosition...) pass that restores every other object's
    // saved position on load (the board doesn't exist in the scene yet at
    // that point, so that pass silently skips it). Apply the saved position
    // here instead, right after the group exists - otherwise any position
    // saved for "cork-board" is dropped on every reload and it always
    // resets to these hardcoded coordinates.
    applyConfiguredPosition("cork-board", boardGroup);

    return boardGroup;
  }

  function addMyPhoto(scene) {
    const photoTexture = loadSharedTexture("assets/my_pic.png", { colorSpace: THREE.SRGBColorSpace });
    photoTexture.magFilter = THREE.LinearFilter;
    photoTexture.minFilter = THREE.LinearMipmapLinearFilter;
    photoTexture.anisotropy = 1;

    const photoGroup = furnitureGroup(scene, "my-photo", "Photo de Mateo");
    const photoFrame = new THREE.Mesh(
      new THREE.BoxGeometry(0.58, 0.78, 0.05),
      material(0x332a25, 0.72)
    );
    photoFrame.position.set(8.35, 4.25, -5.68);
    photoGroup.add(photoFrame);

    const photo = new THREE.Mesh(
      new THREE.PlaneGeometry(0.5, 0.7),
      new THREE.MeshStandardMaterial({ map: photoTexture, roughness: 0.78, metalness: 0, side: THREE.DoubleSide })
    );
    photo.position.set(8.35, 4.25, -5.645);
    photoGroup.add(photo);

    const photoLabel = createPropLabel("À PROPOS DE MOI", {
      fontSize: 42,
      fontWeight: 700,
      strokeWidth: 2,
      width: 1.32,
      height: 0.16,
      canvasWidth: 900,
      canvasHeight: 110,
      backgroundColor: "transparent",
      textColor: "#ffffff",
      outlineColor: "#111713"
    });
    photoLabel.name = "my-photo-label";
    photoLabel.position.set(8.35, 4.78, -5.64);
    photoGroup.add(photoLabel);

    const photoReturnLabel = createPropLabel("RETOUR", {
      fontSize: 42,
      fontWeight: 700,
      strokeWidth: 2,
      width: 0.72,
      height: 0.16,
      canvasWidth: 520,
      canvasHeight: 110,
      backgroundColor: "transparent",
      textColor: "#ffffff",
      outlineColor: "#111713"
    });
    photoReturnLabel.name = "my-photo-return-label";
    photoReturnLabel.position.set(8.35, 3.72, -5.64);
    photoReturnLabel.visible = false;
    photoGroup.add(photoReturnLabel);

    centerFurniturePivot(photoGroup);
    photoLabel.userData.revealBaseX = photoLabel.position.x;
    photoReturnLabel.userData.revealBaseX = photoReturnLabel.position.x;
    applyConfiguredPosition("my-photo", photoGroup);
    return photoGroup;
  }

  function addSlamWallInfo(scene) {
    const canvas = document.createElement("canvas");
    canvas.width = 720;
    canvas.height = 420;
    const context = canvas.getContext("2d");
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.shadowColor = "rgba(0, 0, 0, .72)";
    context.shadowBlur = 1;
    context.lineWidth = 5;
    context.lineJoin = "round";
    context.lineCap = "round";
    context.strokeStyle = "rgba(7, 15, 14, .96)";
    const paintText = (text, x, y) => {
      context.strokeText(text, x, y);
      context.fillText(text, x, y);
    };
    context.fillStyle = "#b9e8dc";
    context.font = "700 48px 'Space Grotesk', sans-serif";
    paintText("PARCOURS SLAM", 38, 72);
    context.fillStyle = "#4fc1bb";
    context.font = "500 18px 'DM Mono', monospace";
    paintText("FORMATION + OBJECTIF  /  2026", 40, 108);
    context.fillStyle = "#eee9d8";
    context.font = "400 22px 'Space Grotesk', sans-serif";
    const lines = [
      "Première année de BTS SIO option SLAM,",
      "en Centre-Val-de-Loire.",
      "",
      "Un parcours en construction vers le métier",
      "de développeur informatique."
    ];
    lines.forEach((line, index) => paintText(line, 40, 164 + index * 32));
    context.fillStyle = "#91aaa4";
    context.font = "500 17px 'DM Mono', monospace";
    paintText("DÉVELOPPEMENT WEB  ·  GAME DEV  ·  SLAM", 40, 370);

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    const panel = new THREE.Mesh(
      new THREE.PlaneGeometry(1.55, 0.9),
      new THREE.MeshBasicMaterial({ map: texture, transparent: true, side: THREE.DoubleSide, depthTest: false, depthWrite: false })
    );
    panel.position.set(9.55, 4.25, -5.58);
    panel.name = "slam-wall-info";
    panel.renderOrder = 100;
    panel.visible = false;
    scene.add(panel);
    return panel;
  }

  function createWorldTitleLabel() {
    const titleGroup = new THREE.Group();
    titleGroup.name = "world-title-label";
    titleGroup.userData.editorId = "world-title-label";

    const canvas = document.createElement("canvas");
    canvas.width = 1600;
    canvas.height = 720;
    const context = canvas.getContext("2d");

    context.clearRect(0, 0, canvas.width, canvas.height);
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.shadowColor = "rgba(0, 0, 0, 0.35)";
    context.shadowBlur = 40;

    context.fillStyle = "#f8efe3";
    context.font = "600 150px 'Space Grotesk', sans-serif";
    context.strokeStyle = "#000000";
    context.lineWidth = 14;
    context.lineJoin = "round";
    const lines = ["Bonjour !", "Bienvenue sur mon", "Portfolio"];
    const titleStartY = 155;
    const titleLineGap = 150;
    lines.forEach((line, index) => {
      context.strokeText(line, canvas.width / 2, titleStartY + index * titleLineGap);
      context.fillText(line, canvas.width / 2, titleStartY + index * titleLineGap);
    });

    context.font = "500 34px 'DM Mono', monospace";
    context.letterSpacing = "0.18em";
    context.fillStyle = "rgba(245, 227, 196, 0.92)";
    context.lineWidth = 5;
    context.strokeText("MATEO LEUILLIER / BTS SIO SLAM", canvas.width / 2, 640);
    context.fillText("MATEO LEUILLIER / BTS SIO SLAM", canvas.width / 2, 640);

    context.font = "500 28px 'DM Mono', monospace";
    context.fillStyle = "rgba(216, 210, 191, 0.9)";
    context.lineWidth = 4;
    context.strokeText("CENTRE-VAL-DE-LOIRE / FRANCE", canvas.width / 2, 688);
    context.fillText("CENTRE-VAL-DE-LOIRE / FRANCE", canvas.width / 2, 688);

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.minFilter = THREE.NearestFilter;
    texture.magFilter = THREE.NearestFilter;

    const material = new THREE.MeshBasicMaterial({ map: texture, transparent: true, side: THREE.DoubleSide, depthWrite: false });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(9.4, 4.5), material);
    mesh.name = "world-title-label-mesh";
    titleGroup.add(mesh);
    titleGroup.position.set(-1.8, 5.1, -5.82);
    titleGroup.rotation.y = 0;
    return titleGroup;
  }

  function loadRoomProps() {
    const textureLoader = new THREE.TextureLoader();
    const televisionTexture = textureLoader.load("assets/textures/television.png");
    const cassetteTextures = [
      "assets/textures/cassettes/cassette-jaune.png",
      "assets/textures/cassettes/cassette-orange.png",
      "assets/textures/cassettes/cassette-violette.png",
      "assets/textures/cassettes/vhs.png"
    ].map((path) => {
      const texture = textureLoader.load(path);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.magFilter = THREE.NearestFilter;
      texture.minFilter = THREE.NearestFilter;
      texture.anisotropy = 1;
      return texture;
    });
    televisionTexture.colorSpace = THREE.SRGBColorSpace;
    televisionTexture.magFilter = THREE.NearestFilter;
    televisionTexture.minFilter = THREE.NearestFilter;

    onVisible(container, () => onIdle(() => {
      loadSharedModel("assets/models/television.mtl", "assets/models/television.obj").then((template) => {
        const rawTelevision = template.clone();
        const model = centerModelPivot(rawTelevision);
        roomTelevision = model;
        roomTelevision.position.set(6.0, 1.02, -5.15);
        roomTelevision.rotation.y = Math.PI - 0.12;
        roomTelevision.scale.setScalar(1.28);
        applyConfiguredPosition("television", roomTelevision);
        rawTelevision.traverse((part) => {
          if (!part.isMesh) return;
          part.castShadow = false;
          part.receiveShadow = false;
          const clonedMaterial = part.material.clone();
          clonedMaterial.map = televisionTexture;
          if (part.name.toLowerCase() === "screen") {
            roomBaseScreenMap = part.material.map;
            if (roomBaseScreenMap) {
              roomBaseScreenMap.magFilter = THREE.NearestFilter;
              roomBaseScreenMap.minFilter = THREE.NearestFilter;
              roomBaseScreenMap.anisotropy = 1;
              roomBaseScreenMap.needsUpdate = true;
            }
            roomBaseScreenUvs = part.geometry.attributes.uv.clone();
            part.geometry.setAttribute("uv1", roomBaseScreenUvs.clone());
            roomDynamicScreenUvs = mapScreenUvs(part);
            roomScreenMaterial = clonedMaterial;
            addRoomCrtEffect(roomScreenMaterial);
          }
          part.material = clonedMaterial;
        });
        scene.add(roomTelevision);
        televisionGlow = new THREE.SpotLight(0xffa85c, 5.5, 5, 0.58, 0.55, 1.5);
        televisionGlow.position.set(0, 0.62, 0.5);
        const televisionGlowTarget = new THREE.Object3D();
        televisionGlowTarget.position.set(0, 0.62, 4);
        rawTelevision.add(televisionGlow, televisionGlowTarget);
        televisionGlow.target = televisionGlowTarget;
        drawRoomScreen(projects[0] || { title: "SIGNAL", meta: "READY", description: "" }, true);
        roomTelevision.visible = false;
        prepareRoomModel(roomTelevision).then(() => {
          roomTelevision.visible = true;
        });
      }, (error) => console.error("Impossible de charger le modèle TV de la pièce.", error));
    }, { timeout: 2500 }));

    onVisible(container, () => onIdle(() => {
      loadSharedModel("assets/models/Cassette.mtl", "assets/models/Cassette.obj").then((template) => {
        const cassettePositions = [
          [10.42, 0.34, -4.08],
          [11.18, 0.34, -4.08],
          [10.42, 1.21, -4.08],
          [11.18, 1.21, -4.08],
          // Cassettes 5 à 7 : même repli qu'avant (dernier emplacement), leurs positions réelles viennent de positions.json.
          [11.18, 1.21, -4.08],
          [11.18, 1.21, -4.08],
          [11.18, 1.21, -4.08],
          // Cassette 8 (FPS Shooter) : posée sur la pile. À ajuster avec « ÉDITER LA PIÈCE » > Cassette 8 si besoin.
          [10.8, 2.08, -4.08]
        ];
        const cassetteRotations = [-0.04, 0.04, -0.03, 0.03];
        projects.forEach((project, index) => {
          const rawCassette = template.clone();
          const cassette = centerModelPivot(rawCassette);
          const [x, y, z] = cassettePositions[index] || cassettePositions[cassettePositions.length - 1];
          cassette.position.set(x, y, z);
          cassette.rotation.set(0, cassetteRotations[index] || 0, 0);
          cassette.scale.setScalar(0.96);
          applyConfiguredPosition(`cassette-${index + 1}`, cassette);
          rawCassette.traverse((part) => {
            if (!part.isMesh) return;
            part.castShadow = true;
            part.receiveShadow = true;
            part.material = part.material.clone();
            part.material.map = cassetteTextures[index % cassetteTextures.length];
            if (part.material.map) {
              part.material.map.magFilter = THREE.NearestFilter;
              part.material.map.minFilter = THREE.NearestFilter;
              part.material.map.anisotropy = 1;
              part.material.map.needsUpdate = true;
            }
          });
          const label = createPropLabel(project.title);
          label.position.set(0, 0.064, 0.316);
          rawCassette.add(label);
          const shouldBeVisible = !cassetteStates.get(index);
          cassette.visible = false;
          scene.add(cassette);
          roomCassettes[index] = cassette;
          prepareRoomModel(cassette).then(() => {
            cassette.visible = shouldBeVisible;
            markShadowsDirty();
          });
        });
      }, (error) => console.error("Impossible de charger le modèle cassette de la pièce.", error));
    }, { timeout: 2500 }));

    loadSharedModel("assets/models/cup.mtl", "assets/models/cup.obj").then((template) => {
      const rawCup = template.clone();
      const model = centerModelPivot(rawCup);
      roomCup = model;
      roomCup.name = "cup";
      roomCup.position.set(-5.5, 1.78, -2.2);
      roomCup.scale.setScalar(1.35);
      applyConfiguredPosition("cup", roomCup);
      rawCup.traverse((part) => {
        if (!part.isMesh) return;
        part.castShadow = true;
        part.receiveShadow = true;
        const materials = Array.isArray(part.material) ? part.material : [part.material];
        materials.forEach((material) => {
          if (!material.map) return;
          material.map.magFilter = THREE.NearestFilter;
          material.map.minFilter = THREE.NearestFilter;
          material.map.anisotropy = 1;
          material.map.needsUpdate = true;
        });
      });
      const cupLabel = createPropLabel("CRÉDITS", { fontSize: 48, fontWeight: 700, strokeWidth: 1.6, width: 0.4, height: 0.15, canvasHeight: 128 });
      cupLabel.position.set(0, 0.30, 0.2);
      rawCup.add(cupLabel);
      roomCup.visible = false;
      scene.add(roomCup);
      prepareRoomModel(roomCup).then(() => {
        roomCup.visible = true;
        markShadowsDirty();
      });
    }, (error) => console.error("Impossible de charger le modèle cup de la pièce.", error));

    loadSharedModel("assets/models/phone.mtl", "assets/models/phone.obj").then((template) => {
      const rawPhone = template.clone();
      const model = centerModelPivot(rawPhone);
      roomPhone = model;
      roomPhoneModel = rawPhone;
      roomPhone.name = "phone";
      roomPhone.position.set(-5.25, 2.15, -2.35);
      roomPhone.rotation.y = Math.PI;
      roomPhone.scale.setScalar(0.8);
      applyConfiguredPosition("phone", roomPhone);
      rawPhone.traverse((part) => {
        if (!part.isMesh) return;
        part.castShadow = true;
        part.receiveShadow = true;
        const materials = Array.isArray(part.material) ? part.material : [part.material];
        materials.forEach((material) => {
          if (!material.map) return;
          material.map.magFilter = THREE.NearestFilter;
          material.map.minFilter = THREE.NearestFilter;
          material.map.anisotropy = 1;
          material.map.needsUpdate = true;
        });
      });
      const phoneLabel = createPropLabel("CONTACT", { fontSize: 64, fontWeight: 700, strokeWidth: 1.6, width: 0.42, height: 0.14, canvasHeight: 128, backgroundColor: "transparent", textColor: "#ffffff" });
      phoneLabel.position.set(rawPhone.position.x, 0.68, rawPhone.position.z - 0.13);
      phoneLabel.rotation.y = Math.PI;
      roomPhone.add(phoneLabel);
      roomPhone.visible = false;
      scene.add(roomPhone);
      prepareRoomModel(roomPhone).then(() => {
        roomPhone.visible = true;
        markShadowsDirty();
      });
    }, (error) => console.error("Impossible de charger le modèle téléphone de la pièce.", error));

    loadSharedModel("assets/models/laptop.mtl", "assets/models/laptop.obj").then((template) => {
      const rawLaptop = template.clone();
      const model = centerModelPivot(rawLaptop);
      roomLaptop = model;
      roomLaptop.name = "laptop";
      roomLaptop.position.set(-5.1, 1.72, -2.2);
      roomLaptop.rotation.y = -0.9;
      roomLaptop.scale.setScalar(1.5);
      applyConfiguredPosition("laptop", roomLaptop);
      rawLaptop.traverse((part) => {
        if (!part.isMesh) return;
        part.castShadow = true;
        part.receiveShadow = true;
        const materials = Array.isArray(part.material) ? part.material : [part.material];
        materials.forEach((material) => {
          if (!material.map) return;
          material.map.magFilter = THREE.NearestFilter;
          material.map.minFilter = THREE.NearestFilter;
          material.map.anisotropy = 1;
          material.map.needsUpdate = true;
        });
      });
      const laptopScreenCanvas = document.createElement("canvas");
      laptopScreenCanvas.width = 900;
      laptopScreenCanvas.height = 180;
      const laptopScreenContext = laptopScreenCanvas.getContext("2d");
      laptopScreenContext.textAlign = "center";
      laptopScreenContext.textBaseline = "middle";
      laptopScreenContext.lineWidth = 3;
      laptopScreenContext.strokeStyle = "#111713";
      laptopScreenContext.fillStyle = "#ffffff";
      laptopScreenContext.font = "700 72px 'Space Grotesk', sans-serif";
      laptopScreenContext.strokeText("MES PROJETS", 450, 90);
      laptopScreenContext.fillText("MES PROJETS", 450, 90);
      const laptopScreenTexture = new THREE.CanvasTexture(laptopScreenCanvas);
      laptopScreenTexture.colorSpace = THREE.SRGBColorSpace;
      laptopScreenTexture.minFilter = THREE.NearestFilter;
      laptopScreenTexture.magFilter = THREE.NearestFilter;
      const laptopScreenLabel = new THREE.Mesh(
        new THREE.PlaneGeometry(1.0, 0.42),
        new THREE.MeshBasicMaterial({ map: laptopScreenTexture, transparent: true, side: THREE.FrontSide, depthTest: true, depthWrite: true })
      );
      laptopScreenLabel.position.set(0, 0.4, 0.35);
      laptopScreenLabel.rotation.set(0.35, Math.PI, 0);
      laptopScreenLabel.renderOrder = 20;
      laptopScreenLabel.userData.interactionType = "laptop-screen";
      rawLaptop.add(laptopScreenLabel);
      roomLaptop.visible = false;
      scene.add(roomLaptop);
      prepareRoomModel(roomLaptop).then(() => {
        roomLaptop.visible = true;
        markShadowsDirty();
      });
    }, (error) => console.error("Impossible de charger le modèle laptop de la pièce.", error));

  }

  function getEditorObjects() {
    const props = [
      { id: "world-title-label", label: "Titre d'accueil", object: scene.getObjectByName("world-title-label") },
      { id: "television", label: "Télévision", object: roomTelevision },
      { id: "cup", label: "Tasse", object: roomCup },
      { id: "laptop", label: "Laptop", object: roomLaptop },
      { id: "phone", label: "Téléphone", object: roomPhone },
      { id: "cork-board", label: "Tableau en liège", object: scene.getObjectByName("cork-board") },
      { id: "my-photo", label: "Photo de Mateo", object: scene.getObjectByName("my-photo") },
      { id: "scratch-trophy", label: "Trophée Scratch", object: scene.getObjectByName("scratch-trophy") },
      { id: "python-trophy", label: "Trophée Python", object: scene.getObjectByName("python-trophy") },
      { id: "csharp-trophy", label: "Trophée C#", object: scene.getObjectByName("csharp-trophy") },
      { id: "html-trophy", label: "Trophée HTML", object: scene.getObjectByName("html-trophy") },
      { id: "godot-trophy", label: "Trophée Godot", object: scene.getObjectByName("godot-trophy") },
      { id: "css-trophy", label: "Trophée CSS", object: scene.getObjectByName("css-trophy") },
      { id: "javascript-trophy", label: "Trophée JavaScript", object: scene.getObjectByName("javascript-trophy") },
      { id: "linux-penguin", label: "Pingouin Linux", object: scene.getObjectByName("linux-penguin") },
      { id: "php-elephant", label: "Éléphant PHP", object: scene.getObjectByName("php-elephant") },
      { id: "sql-trophy", label: "SQL", object: scene.getObjectByName("sql-trophy") },
      { id: "github-octocat", label: "Mascotte GitHub", object: scene.getObjectByName("github-octocat") },
      { id: "java-cup-trophy", label: "Java", object: scene.getObjectByName("java-cup-trophy") },
      { id: "salon-return-plant", label: "Plante retour salon", object: scene.getObjectByName("salon-return-plant") },
      ...roomCassettes.map((object, index) => ({ id: `cassette-${index + 1}`, label: `Cassette ${index + 1}`, object }))
    ];
    const furniture = [
      ["kitchen", "Cuisine / îlot"],
      ["dining-table", "Table et chaises"],
      ["sofa", "Canapé en L"],
      ["coffee-table", "Table basse"],
      ["tv-stand", "Meuble TV"],
      ["shelf", "Étagère"],
      ["shelf-secondary", "Deuxième étagère"],
      ["shelf-tertiary", "Troisième étagère"],
      ["plant", "Plante"]
    ].map(([id, label]) => ({ id, label, object: scene.getObjectByName(id) }));
    return [...props, ...furniture].filter((entry) => entry.object);
  }

  function syncEditorFields() {
    if (!editor.selected) return;
    const { object } = editor.selected;
    ["x", "y", "z"].forEach((axis) => document.querySelector(`#editor-${axis}`).value = object.position[axis].toFixed(2));
    document.querySelector("#editor-rotation").value = THREE.MathUtils.radToDeg(object.rotation.y).toFixed(1);
    document.querySelector("#editor-scale").value = getObjectScaleValue(object).toFixed(2);
  }

  function selectEditorObject(id) {
    editor.selected = getEditorObjects().find((entry) => entry.id === id) || null;
    if (editor.selected) syncEditorFields();
  }

  function setEditorMode(isActive) {
    editor.active = isActive;
    document.body.classList.toggle("is-room-editing", isActive);
    document.querySelector("#roomEditor")?.classList.toggle("is-visible", isActive);
    if (isActive) {
      const timeInput = document.querySelector("#editor-time");
      if (timeInput) {
        const minutes = roomTime.overrideMinutes ?? (new Date().getHours() * 60 + new Date().getMinutes());
        timeInput.value = `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
      }
      const select = document.querySelector("#editor-object");
      select.innerHTML = getEditorObjects().map((entry) => `<option value="${entry.id}">${entry.label}</option>`).join("");
      editor.cameraPosition.copy(camera.position);
      editor.cameraQuaternion.copy(camera.quaternion);
      camera.rotation.reorder("YXZ");
      editor.yaw = camera.rotation.y;
      editor.pitch = camera.rotation.x;
      updateCameraProjection();
      selectEditorObject(editor.selected?.id || "television");
      return;
    }
    toggleCameraMode(false);
    editor.keys.clear();
    if (presentationCameraPose) {
      applyPresentationCamera();
    } else {
      camera.position.set(-7.2, 5.6, 1.4);
      camera.lookAt(1.2, 1.7, -2.0);
    }
    updateCameraProjection();
  }

  function createRoomEditor() {
    const panel = document.createElement("aside");
    panel.id = "roomEditor";
    panel.className = "room-editor";
    panel.innerHTML = `<div class="room-editor-title">ÉDITION LIBRE</div><button type="button" id="roomEditorClose">QUITTER</button><label>Heure simulée<input id="editor-time" type="time" step="60"><button type="button" id="roomEditorResetTime">HEURE RÉELLE</button></label><label>Objet<select id="editor-object"></select></label><div class="editor-fields"><label>X<input id="editor-x" type="number" step="0.05"></label><label>Y<input id="editor-y" type="number" step="0.05"></label><label>Z<input id="editor-z" type="number" step="0.05"></label></div><label>Rotation Y<input id="editor-rotation" type="number" step="1"></label><label>Grossissement<input id="editor-scale" type="number" step="0.05" min="0.1" max="10"></label><label>Caméra<div class="camera-position-control"><select id="editor-camera-position"></select><button type="button" id="roomEditorOverwriteCamera" title="Remplacer la caméra choisie par la position actuelle">ÉCRASER</button></div></label><button type="button" id="roomEditorSave">VALIDER</button><button type="button" id="roomEditorClearCache">VIDER LE CACHE</button><p id="roomEditorStatus" role="status">Modifications non enregistrées</p><p>H : activer / quitter la caméra<br>ZQSD : se déplacer<br>A / E : descendre / monter<br>Souris : regarder autour<br>R : enregistrer la caméra</p>`;
    container.parentElement.appendChild(panel);
    const timeInput = panel.querySelector("#editor-time");
    timeInput.addEventListener("input", (event) => {
      const [hours, minutes] = event.target.value.split(":").map(Number);
      if (Number.isInteger(hours) && Number.isInteger(minutes)) {
        roomTime.overrideMinutes = hours * 60 + minutes;
        refreshSky();
      }
    });
    panel.querySelector("#roomEditorResetTime").addEventListener("click", () => {
      roomTime.overrideMinutes = null;
      const now = new Date();
      timeInput.value = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
      refreshSky();
    });
    const select = panel.querySelector("#editor-object");
    select.addEventListener("change", () => selectEditorObject(select.value));
    panel.querySelector("#editor-camera-position").addEventListener("change", (event) => {
      if (event.target.value !== "") applySavedCameraPosition(event.target.value);
    });
    panel.querySelector("#roomEditorOverwriteCamera").addEventListener("click", overwriteCameraPosition);
    ["x", "y", "z"].forEach((axis) => panel.querySelector(`#editor-${axis}`).addEventListener("input", (event) => {
      if (editor.selected) {
        editor.selected.object.position[axis] = Number(event.target.value) || 0;
        saveEditorPositions();
      }
    }));
    panel.querySelector("#editor-rotation").addEventListener("input", (event) => {
      if (editor.selected) {
        editor.selected.object.rotation.y = THREE.MathUtils.degToRad(Number(event.target.value) || 0);
        saveEditorPositions();
      }
    });
    panel.querySelector("#editor-scale").addEventListener("input", (event) => {
      if (editor.selected) {
        const nextScale = THREE.MathUtils.clamp(Number(event.target.value) || 1, 0.1, 10);
        editor.selected.object.scale.setScalar(nextScale);
        saveEditorPositions();
      }
    });
    panel.querySelector("#roomEditorSave").addEventListener("click", validateEditorPositions);
    panel.querySelector("#roomEditorClearCache").addEventListener("click", async () => {
      clearSharedCache();
      const status = panel.querySelector("#roomEditorStatus");
      status.textContent = "Vidage du cache et rechargement des ressources…";
      try {
        if ("caches" in window) {
          const cacheNames = await window.caches.keys();
          await Promise.all(cacheNames.map((cacheName) => window.caches.delete(cacheName)));
        }
      } catch (error) {
        console.warn("Impossible de vider Cache Storage :", error);
      }
      const reloadUrl = new URL(window.location.href);
      reloadUrl.searchParams.set("asset-cache-bust", Date.now().toString());
      window.location.replace(reloadUrl.toString());
    });
    panel.querySelector("#roomEditorClose").addEventListener("click", () => setEditorMode(false));
    window.addEventListener("keydown", (event) => {
      if (!editor.active) return;
      const key = event.key.toLowerCase();
      if (key === "h") {
        toggleCameraMode();
        event.preventDefault();
        return;
      }
      if (!editor.cameraMode) return;
      if (["z", "q", "s", "d", "a", "e"].includes(key)) {
        editor.keys.add(key);
        event.preventDefault();
      }
      if (key === "r") {
        saveCameraPosition();
        event.preventDefault();
      }
    });
    window.addEventListener("keyup", (event) => editor.keys.delete(event.key.toLowerCase()));
    return panel;
  }

  const pointer = { x: 0, y: 0 };
  const canvasBounds = { left: 0, top: 0, width: 1, height: 1 };
  const roomInteractionPointer = new THREE.Vector2();
  const roomInteractiveObjects = [];
  let pendingRoomPointer = null;
  let roomPointerFrame = 0;

  function updateCanvasBounds() {
    const bounds = renderer.domElement.getBoundingClientRect();
    canvasBounds.left = bounds.left;
    canvasBounds.top = bounds.top;
    canvasBounds.width = bounds.width || 1;
    canvasBounds.height = bounds.height || 1;
  }

  function resize() {
    renderer.setSize(container.clientWidth, container.clientHeight, false);
    updateCameraProjection();
    updateTrophyShowcaseAnchor();
    updateTrophyShowcaseFit();
    composer.setSize(container.clientWidth, container.clientHeight);
    outlinePass.resolution.set(container.clientWidth, container.clientHeight);
    sunlight.resize();
    updateCanvasBounds();
    if (activeRoomScreenProject) drawRoomScreen(activeRoomScreenProject, activeRoomScreenEjected);
  }
  function onPointerMove(event) {
    pointer.x = (event.clientX / window.innerWidth - 0.5) * 2;
    pointer.y = (event.clientY / window.innerHeight - 0.5) * 2;
  }
  function updateFreeCamera(deltaTime) {
    const distance = editor.speed * deltaTime;
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
    forward.y = 0;
    forward.normalize();
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
    right.y = 0;
    right.normalize();
    if (editor.keys.has("z")) camera.position.addScaledVector(forward, distance);
    if (editor.keys.has("s")) camera.position.addScaledVector(forward, -distance);
    if (editor.keys.has("q")) camera.position.addScaledVector(right, -distance);
    if (editor.keys.has("d")) camera.position.addScaledVector(right, distance);
    if (editor.keys.has("a")) camera.position.y -= distance;
    if (editor.keys.has("e")) camera.position.y += distance;
    applyCameraRotation();
  }

  // scene.getObjectByName() parcourt toute la scène : on mémorise les objets trouvés (tant qu'ils restent dans la scène).
  const namedObjectCache = new Map();
  function getNamedObject(name) {
    const cached = namedObjectCache.get(name);
    if (cached && cached.parent) return cached;
    const found = scene.getObjectByName(name);
    if (found) namedObjectCache.set(name, found);
    else namedObjectCache.delete(name);
    return found;
  }
  let cachedTelevisionScreen = null;
  let cachedTelevisionScreenOwner = null;
  function getTelevisionScreen() {
    if (!roomTelevision) return null;
    if (cachedTelevisionScreenOwner !== roomTelevision || !cachedTelevisionScreen) {
      cachedTelevisionScreen = roomTelevision.getObjectByName("screen") || null;
      cachedTelevisionScreenOwner = roomTelevision;
    }
    return cachedTelevisionScreen;
  }

  function getRoomInteraction(event) {
    if (editor.active || cameraTransition || showcasedTrophyName) return null;
    roomInteractionPointer.set(
      ((event.clientX - canvasBounds.left) / canvasBounds.width) * 2 - 1,
      -((event.clientY - canvasBounds.top) / canvasBounds.height) * 2 + 1
    );
    editor.raycaster.setFromCamera(roomInteractionPointer, camera);
    roomInteractiveObjects.length = 0;
    const plantReturnLabel = getNamedObject("plant-return-label");
    const salonReturnPlantLabel = getNamedObject("salon-return-plant-label");
    const projectsLabel = getNamedObject("projects-label");
    const shelfReturnButton = getNamedObject("shelf-return-button");
    const shelfSkillsLabel = getNamedObject("shelf-skills-label");
    const corkBoard = getNamedObject("cork-board");
    const myPhoto = getNamedObject("my-photo");
    const myPhotoReturnLabel = getNamedObject("my-photo-return-label");
    if (activeInteractionCameraIndex === 0) {
      if (myPhotoReturnLabel) roomInteractiveObjects.push(myPhotoReturnLabel);
    } else if (myPhoto) {
      roomInteractiveObjects.push(myPhoto);
    }
    if (activeInteractionCameraIndex === 2) {
      if (roomCup) roomInteractiveObjects.push(roomCup);
      if (roomLaptop) roomInteractiveObjects.push(roomLaptop);
      if (roomPhone) roomInteractiveObjects.push(roomPhone);
      const shelfReturnHitZone = getNamedObject("shelf-return-hit-zone");
      if (shelfReturnHitZone) roomInteractiveObjects.push(shelfReturnHitZone);
    } else if (activeInteractionCameraIndex === 3) {
      if (plantReturnLabel) roomInteractiveObjects.push(plantReturnLabel);
      if (projectsLabel) roomInteractiveObjects.push(projectsLabel);
      const shelfModel = getNamedObject("shelf-model");
      if (shelfModel) roomInteractiveObjects.push(shelfModel);
      if (shelfSkillsLabel) roomInteractiveObjects.push(shelfSkillsLabel);
    } else if (activeInteractionCameraIndex === 4) {
      roomCassettes.forEach((cassette, index) => {
        if (cassette?.visible && !cassetteStates.get(index)) roomInteractiveObjects.push(cassette);
      });
      if (roomTelevision) roomInteractiveObjects.push(roomTelevision);
      if (salonReturnPlantLabel) roomInteractiveObjects.push(salonReturnPlantLabel);
    } else if (activeInteractionCameraIndex === 5) {
      roomInteractiveObjects.push(...shelfTrophies);
      if (shelfReturnButton) roomInteractiveObjects.push(shelfReturnButton);
    } else if (activeInteractionCameraIndex === 9) {
      if (corkBoard) roomInteractiveObjects.push(corkBoard);
    }
    const hits = editor.raycaster.intersectObjects(roomInteractiveObjects, true);
    const hit = hits[0];
    if (hit) {
      const isShelfObjectInteraction =
        hit.object.name === "shelf-return-button"
        || shelfTrophies.some((trophy) => trophy.getObjectById(hit.object.id));
      if (isShelfObjectInteraction && !isOnSkillsCameraView()) return null;
      let hitObject = hit.object;
      while (hitObject) {
        if (hitObject.userData?.interactionType === "laptop-screen") {
          return { type: "laptop", action: "projects" };
        }
        if (hitObject.name === "plant-return-label") return { type: "return-main" };
        if (hitObject.name === "my-photo-return-label") return { type: "about-return" };
        if (hitObject.name === "my-photo" || hitObject.name === "my-photo-label") return { type: "about-me" };
        if (hitObject.name === "shelf-return-button") return { type: "return-salon", highlightObject: hitObject };
        if (hitObject.name === "projects-label") return { type: "projects" };
        if (hitObject.name === "shelf-model" || hitObject.name === "shelf-skills-label") return { type: "camera", index: 5 };
        if (hitObject.userData?.interactionType === "return") {
          const targetIndex = Number(hitObject.userData.returnTargetCameraIndex ?? 0);
          const highlightObject = hitObject.name === "shelf-return-hit-zone" ? shelfReturnButton : hitObject;
          return targetIndex === 3
            ? { type: "return-salon", highlightObject }
            : { type: "return-main", highlightObject };
        }
        if (hitObject.userData?.interactionType === "camera") return { type: "camera", index: Number(hitObject.userData.cameraIndex ?? 5), highlightObject: hitObject };
        if (hitObject.userData?.interactionType === "mailto") {
          return { type: "mailto", href: hitObject.userData.actionUrl || "mailto:mateoleuillier@outlook.fr", highlightObject: hitObject };
        }
        hitObject = hitObject.parent;
      }
      const cassetteIndex = roomCassettes.findIndex((cassette) => cassette?.getObjectById(hit.object.id));
      if (cassetteIndex !== -1) return { type: "cassette", index: cassetteIndex };
      if (roomTelevision?.getObjectById(hit.object.id)) {
        const screenMesh = getTelevisionScreen();
        const actionUv = hit.object === screenMesh ? hit.uv1 : hit.uv;
        if (hit.object === screenMesh && isRoomAction(actionUv, 255, 0, 0)) return { type: "television-action", action: "red" };
        if (hit.object === screenMesh && isRoomAction(actionUv, 0, 0, 255)) return { type: "television-action", action: "blue" };
        return { type: "television" };
      }
      if (roomCup?.getObjectById(hit.object.id)) return { type: "cup" };
      if (roomLaptop?.getObjectById(hit.object.id)) return { type: "laptop" };
      if (roomPhone?.getObjectById(hit.object.id)) return { type: "phone" };
      const trophy = shelfTrophies.find((entry) => entry.getObjectById(hit.object.id));
      if (trophy) return { type: "trophy", name: trophy.name };
    }

    return null;
  }

  function getInteractionHighlight(interaction) {
    if (!interaction) return null;
    if (interaction.highlightObject) return interaction.highlightObject;
    if (interaction.type === "cassette") return roomCassettes[interaction.index] || null;
    if (interaction.type === "about-me") return getNamedObject("my-photo") || null;
    if (interaction.type === "about-return") return getNamedObject("my-photo-return-label") || null;
    if (interaction.type === "television" || interaction.type === "television-action") return roomTelevision;
    if (interaction.type === "cup") return roomCup;
    if (interaction.type === "laptop") return roomLaptop;
    if (interaction.type === "phone") return roomPhoneModel;
    if (interaction.type === "trophy") return shelfTrophies.find((entry) => entry.name === interaction.name) || null;
    if (interaction.type === "return-main") return getNamedObject("plant") || null;
    if (interaction.type === "projects") return getNamedObject("tv-stand") || null;
    if (interaction.type === "camera" && interaction.index === 5) return getNamedObject("shelf-model") || null;
    if (interaction.type === "return-salon") return getNamedObject("shelf-return-button") || null;
    return null;
  }

  function getPointerOnCameraPlane(event, origin, target = new THREE.Vector3()) {
    roomInteractionPointer.set(
      ((event.clientX - canvasBounds.left) / canvasBounds.width) * 2 - 1,
      -((event.clientY - canvasBounds.top) / canvasBounds.height) * 2 + 1
    );
    editor.raycaster.setFromCamera(roomInteractionPointer, camera);
    const planeNormal = camera.getWorldDirection(new THREE.Vector3());
    const cameraPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(planeNormal, origin);
    return editor.raycaster.ray.intersectPlane(cameraPlane, target) ? target : null;
  }

  function isTelevisionDrop(event) {
    if (!roomTelevision) return false;
    roomInteractionPointer.set(
      ((event.clientX - canvasBounds.left) / canvasBounds.width) * 2 - 1,
      -((event.clientY - canvasBounds.top) / canvasBounds.height) * 2 + 1
    );
    editor.raycaster.setFromCamera(roomInteractionPointer, camera);
    return editor.raycaster.intersectObject(roomTelevision, true).length > 0;
  }

  function getCassetteDragQuaternion(object) {
    const facingObject = new THREE.Object3D();
    facingObject.position.copy(object.position);
    facingObject.lookAt(camera.position);
    facingObject.rotateX(Math.PI / 2);
    return facingObject.quaternion.clone();
  }

  function finishCassetteDrag(event, cancelled = false) {
    if (!cassetteDragState || cassetteDragState.pointerId !== event.pointerId) return;
    const { index, object, originalPosition, originalQuaternion, moved } = cassetteDragState;
    const droppedOnTelevision = !cancelled && isTelevisionDrop(event);
    cassetteDragState = null;
    suppressCassetteClick = moved;
    renderer.domElement.releasePointerCapture?.(event.pointerId);
    renderer.domElement.style.cursor = "default";

    if (!moved) return;

    if (droppedOnTelevision) {
      object.position.copy(originalPosition);
      object.quaternion.copy(originalQuaternion);
      roomCassetteSelectHandler?.(index);
      return;
    }

    cassetteReturnAnimations.set(index, {
      object,
      startedAt: performance.now(),
      from: object.position.clone(),
      to: originalPosition.clone(),
      fromQuaternion: object.quaternion.clone(),
      toQuaternion: originalQuaternion.clone()
    });
  }

  function updateCassetteReturns(time) {
    cassetteReturnAnimations.forEach((animation, index) => {
      const progress = THREE.MathUtils.clamp((time - animation.startedAt) / 420, 0, 1);
      const eased = 1 - Math.pow(1 - progress, 3);
      animation.object.position.lerpVectors(animation.from, animation.to, eased);
      animation.object.quaternion.slerpQuaternions(animation.fromQuaternion, animation.toQuaternion, eased);
      if (progress >= 1) cassetteReturnAnimations.delete(index);
    });
  }

  function updateCassetteDragRotation(deltaTime) {
    if (!cassetteDragState?.moved) return;
    const smoothing = 1 - Math.exp(-deltaTime * 14);
    cassetteDragState.object.quaternion.slerp(cassetteDragState.dragQuaternion, smoothing);
  }

  function processRoomPointerMove() {
    roomPointerFrame = 0;
    const event = pendingRoomPointer;
    pendingRoomPointer = null;
    if (!event) return;
    const interaction = getRoomInteraction(event);
    if (interaction?.type === "television-action") {
      roomInteractionPointer.set(
        ((event.clientX - canvasBounds.left) / canvasBounds.width) * 2 - 1,
        -((event.clientY - canvasBounds.top) / canvasBounds.height) * 2 + 1
      );
      editor.raycaster.setFromCamera(roomInteractionPointer, camera);
      const hit = editor.raycaster.intersectObject(getTelevisionScreen(), false)[0];
      if (hit?.uv1) roomActionUniforms.hoverUv.value.copy(hit.uv1);
      roomActionUniforms.hasHoveredAction.value = 1;
    } else {
      roomActionUniforms.hasHoveredAction.value = 0;
    }
    const highlightedObject = getInteractionHighlight(interaction);
    outlinePass.selectedObjects = highlightedObject ? [highlightedObject] : [];
    renderer.domElement.style.cursor = interaction ? "pointer" : "default";
  }

  function handleRoomPointerMove(event) {
    pendingRoomPointer = { clientX: event.clientX, clientY: event.clientY };
    if (!roomPointerFrame) roomPointerFrame = requestAnimationFrame(processRoomPointerMove);
  }

  function handleRoomClick(event) {
    if (suppressCassetteClick) {
      suppressCassetteClick = false;
      return;
    }
    const interaction = getRoomInteraction(event);
    if (!interaction) return;
    if (interaction.type === "cassette") roomCassetteSelectHandler?.(interaction.index);
    if (interaction.type === "about-return") {
      focusOnInitialView();
      return;
    }
    if (interaction.type === "about-me") {
      focusOnCameraIndex(0);
      return;
    }
    if (interaction.type === "television") roomTelevisionHandler?.();
    if (interaction.type === "television-action") roomTelevisionActionHandler?.(interaction.action);
    if (interaction.type === "cup") roomCupHandler?.();
    if (interaction.type === "laptop") roomLaptopHandler?.(interaction.action);
    if (interaction.type === "phone") roomPhoneHandler?.();
    if (interaction.type === "return-main") {
      focusOnInitialView();
      return;
    }
    if (interaction.type === "return-salon") {
      focusOnCameraIndex(3);
      return;
    }
    if (interaction.type === "return") roomReturnHandler?.();
    if (interaction.type === "projects") roomProjectsHandler?.();
    if (interaction.type === "camera") {
      focusOnCameraIndex(interaction.index);
      return;
    }
    if (interaction.type === "mailto") {
      window.location.href = interaction.href;
      return;
    }
    if (interaction.type === "trophy") {
      focusOnTrophyShowcase(interaction.name);
      roomTrophySelectHandler?.(interaction.name);
    }
  }

  function drawAboutPhotoLabel(label, characterCount) {
    const texture = label?.material?.map;
    const canvas = texture?.image;
    if (!canvas) return;
    const context = canvas.getContext("2d");
    const text = "À PROPOS DE MOI";
    const visibleText = text.slice(0, characterCount);
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "#ffffff";
    context.font = "700 42px 'Space Grotesk', sans-serif";
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.lineWidth = 2;
    context.strokeStyle = "#111713";
    context.strokeText(visibleText, canvas.width / 2, canvas.height / 2);
    context.fillText(visibleText, canvas.width / 2, canvas.height / 2);
    texture.needsUpdate = true;
  }

  function updateAboutPhotoPresentation(time) {
    if (!aboutPhotoLabel) aboutPhotoLabel = scene.getObjectByName("my-photo-label");
    if (!aboutPhotoReturnLabel) aboutPhotoReturnLabel = scene.getObjectByName("my-photo-return-label");
    if (!aboutSlamWallInfo) aboutSlamWallInfo = scene.getObjectByName("slam-wall-info");
    if (!aboutPhotoGroup) aboutPhotoGroup = scene.getObjectByName("my-photo");
    const isAboutView = activeInteractionCameraIndex === 0;
    if (isAboutView && !aboutPhotoWasVisible) aboutPhotoRevealStartedAt = time;
    aboutPhotoWasVisible = isAboutView;
    const revealProgress = isAboutView ? THREE.MathUtils.clamp((time - aboutPhotoRevealStartedAt) / 900, 0, 1) : 1;
    const revealEase = 1 - Math.pow(1 - revealProgress, 3);
    if (aboutPhotoLabel) {
      aboutPhotoLabel.visible = true;
      const characterCount = isAboutView ? Math.ceil("À PROPOS DE MOI".length * revealEase) : "À PROPOS DE MOI".length;
      if (characterCount !== aboutPhotoLabelCharacterCount) {
        drawAboutPhotoLabel(aboutPhotoLabel, characterCount);
        aboutPhotoLabelCharacterCount = characterCount;
      }
    }
    if (aboutPhotoReturnLabel) {
      aboutPhotoReturnLabel.visible = isAboutView;
    }
    if (aboutSlamWallInfo) {
      aboutSlamWallInfo.visible = isAboutView;
      aboutSlamWallInfo.material.opacity = isAboutView ? revealEase : 0;
      if (aboutPhotoGroup && !aboutPhotoLayoutInitialized) {
        aboutSlamWallInfo.position.set(aboutPhotoGroup.position.x + 1.2, aboutPhotoGroup.position.y, aboutPhotoGroup.position.z + 0.065);
        aboutPhotoLayoutInitialized = true;
      }
    }
  }

  // Bureau Windows ouvert : l'écran opaque couvre toute la scène, inutile de la calculer (après la fin du fondu).
  // Fiche projet ouverte : la scène est assombrie derrière, 30 fps suffisent.
  let desktopHiddenSince = null;
  let lastThrottledRenderTime = 0;

  // --- Plafond à 60 i/s ---------------------------------------------------------------------------
  // Sur un écran 120/144 Hz la scène était rendue 2 à 2,4 fois plus souvent que nécessaire : c'est
  // du GPU gaspillé (chauffe, throttling, lag sur petite machine) sans gain visible. Sur un écran
  // 60 Hz (ou 75/90 Hz) cela ne change rien : la tolérance est calculée sur la fréquence réelle du
  // navigateur. Ajouter ?fpscap=off à l'URL désactive ce plafond.
  const frameCapEnabled = new URLSearchParams(window.location.search).get("fpscap") !== "off";
  const FRAME_CAP_INTERVAL = 1000 / 60;
  let rafInterval = 1000 / 60;
  let lastRafTime = 0;

  // --- Résolution adaptative ------------------------------------------------------------------------
  // Ne s'active QUE si la machine tient moins de ~36 i/s en continu (après le chargement) : la
  // résolution interne baisse alors d'un cran (100 % -> 85 % -> 72 %). Sur une machine qui suit,
  // rien ne change. Ajouter ?adaptive=off à l'URL la désactive.
  const baseRenderPixelRatio = Math.min(window.devicePixelRatio, qualityProfile.pixelRatio);
  const adaptive = {
    enabled: new URLSearchParams(window.location.search).get("adaptive") !== "off",
    levels: [1, 0.85, 0.72],
    level: 0,
    frames: 0,
    sum: 0,
    last: 0,
    quietUntil: 0
  };
  function updateAdaptiveResolution(time, throttled) {
    const atLowestLevel = adaptive.level >= adaptive.levels.length - 1;
    if (!adaptive.quietUntil) adaptive.quietUntil = time + 5000; // laisse passer le chargement / la compilation
    if (throttled || atLowestLevel || document.hidden || time < adaptive.quietUntil) {
      adaptive.last = 0;
      adaptive.frames = 0;
      adaptive.sum = 0;
      return;
    }
    if (adaptive.last) {
      const delta = time - adaptive.last;
      if (delta < 500) { // un très long arrêt (onglet en arrière-plan, etc.) n'est pas représentatif
        adaptive.sum += Math.min(delta, 100);
        adaptive.frames += 1;
      }
    }
    adaptive.last = time;
    if (adaptive.frames < 90) return;
    const average = adaptive.sum / adaptive.frames;
    adaptive.frames = 0;
    adaptive.sum = 0;
    if (average <= 28) return;
    adaptive.level += 1;
    adaptive.quietUntil = time + 4000; // temps de se stabiliser avant de réévaluer
    adaptive.last = 0;
    renderer.setPixelRatio(baseRenderPixelRatio * adaptive.levels[adaptive.level]);
    resize();
    console.info(`[room] résolution adaptative : ${Math.round(adaptive.levels[adaptive.level] * 100)} % (moyenne ${average.toFixed(1)} ms/image)`);
  }

  function render(time) {
    const bodyClasses = document.body.classList;
    if (bodyClasses.contains("is-desktop-mode")) {
      if (desktopHiddenSince === null) desktopHiddenSince = time;
      if (time - desktopHiddenSince > 700) {
        render.previousTime = undefined;
        requestAnimationFrame(render);
        return;
      }
    } else {
      desktopHiddenSince = null;
      const sheetOpen = bodyClasses.contains("is-sheet-open");
      if (lastRafTime) {
        const rafDelta = time - lastRafTime;
        if (rafDelta > 2 && rafDelta < 50) rafInterval += (rafDelta - rafInterval) * 0.1;
      }
      lastRafTime = time;
      const minInterval = sheetOpen ? 30 : frameCapEnabled ? FRAME_CAP_INTERVAL - rafInterval * 0.5 : 0;
      if (time - lastThrottledRenderTime < minInterval) {
        requestAnimationFrame(render);
        return;
      }
      lastThrottledRenderTime = time;
      if (adaptive.enabled) updateAdaptiveResolution(time, sheetOpen);
    }
    const deltaTime = Math.min(0.05, (time - (render.previousTime || time)) / 1000);
    render.previousTime = time;
    updateDynamicLighting(time);
    if (editor.active && editor.cameraMode) {
      updateFreeCamera(deltaTime);
    } else if (!editor.active) {
      if (cameraTransition) {
        const progress = THREE.MathUtils.clamp((time - cameraTransition.startedAt) / cameraTransition.duration, 0, 1);
        const easedProgress = 1 - Math.pow(1 - progress, 3);
        camera.position.lerpVectors(cameraTransition.fromPosition, cameraTransition.toPosition, easedProgress);
        editor.pitch = THREE.MathUtils.lerp(cameraTransition.fromPitch, cameraTransition.target.rotation.x, easedProgress);
        editor.yaw = THREE.MathUtils.lerp(cameraTransition.fromYaw, cameraTransition.target.rotation.y, easedProgress);
        applyCameraRotation();
        if (progress >= 1) {
          presentationCameraPose = cameraTransition.target;
          const onComplete = cameraTransition.onComplete;
          cameraTransition = null;
          notifyProjectsFocusReached();
          onComplete?.();
        }
      } else if (presentationCameraPose && !introTransitionPending) {
        applyPresentationCamera();
      } else if (!showcasedTrophyName) {
        const targetX = -8.4 + pointer.x * 0.42;
        const targetY = 6.2 - pointer.y * 0.18;
        // 0.025 par image à 60 i/s (comportement d'origine), ramené au temps réel : le mouvement garde
        // la même durée quand la machine descend à 30 i/s ou que l'écran monte à 144 Hz.
        const follow = 1 - Math.pow(1 - 0.025, deltaTime * 60);
        camera.position.x += (targetX - camera.position.x) * follow;
        camera.position.y += (targetY - camera.position.y) * follow;
        camera.lookAt(1.4, 1.7, -2.3);
      }
    }
    updateCassetteDragRotation(deltaTime);
    updateCassetteReturns(time);
    updateAboutPhotoPresentation(time);
    updateTrophyShowcaseTransition();
    updateTrophyShowcaseTilt();
    // Composer (halo de survol) seulement quand un objet est survolé ; sinon rendu direct, bien moins coûteux.
    if (alwaysUseComposer || outlinePass.selectedObjects.length > 0) composer.render();
    else renderer.render(scene, camera);
    sunlight.renderShafts(time);
    if (introTransitionPending) {
      introTransitionPending = false;
      focusOnInitialView();
    }
    requestAnimationFrame(render);
  }

  camera.position.set(presentationCamera.position.x, presentationCamera.position.y, presentationCamera.position.z);
  editor.pitch = presentationCamera.rotation.x;
  editor.yaw = presentationCamera.rotation.y;
  applyCameraRotation();
  resize();
  window.addEventListener("resize", resize);
  window.addEventListener("pointermove", onPointerMove, { passive: true });
  renderer.domElement.addEventListener("pointermove", handleRoomPointerMove);
  renderer.domElement.addEventListener("pointerleave", () => {
    pendingRoomPointer = null;
    if (roomPointerFrame) {
      cancelAnimationFrame(roomPointerFrame);
      roomPointerFrame = 0;
    }
    roomActionUniforms.hasHoveredAction.value = 0;
    outlinePass.selectedObjects = [];
    renderer.domElement.style.cursor = "default";
  });
  renderer.domElement.addEventListener("click", handleRoomClick);
  renderer.domElement.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || editor.active || cameraTransition || showcasedTrophyName) return;
    const interaction = getRoomInteraction(event);
    if (interaction?.type !== "cassette") return;
    const object = roomCassettes[interaction.index];
    const startPoint = object ? getPointerOnCameraPlane(event, object.position) : null;
    if (!object || !startPoint) return;
    cassetteReturnAnimations.delete(interaction.index);
    cassetteDragState = {
      pointerId: event.pointerId,
      index: interaction.index,
      object,
      originalPosition: object.position.clone(),
      originalQuaternion: object.quaternion.clone(),
      dragQuaternion: getCassetteDragQuaternion(object),
      offset: object.position.clone().sub(startPoint),
      moved: false,
      startX: event.clientX,
      startY: event.clientY
    };
    renderer.domElement.setPointerCapture(event.pointerId);
  });
  renderer.domElement.addEventListener("pointermove", (event) => {
    if (!cassetteDragState || cassetteDragState.pointerId !== event.pointerId) return;
    const distance = Math.hypot(event.clientX - cassetteDragState.startX, event.clientY - cassetteDragState.startY);
    if (distance < 4) return;
    const point = getPointerOnCameraPlane(event, cassetteDragState.originalPosition);
    if (!point) return;
    cassetteDragState.moved = true;
    cassetteDragState.object.position.copy(point).add(cassetteDragState.offset);
    renderer.domElement.style.cursor = "grabbing";
    event.preventDefault();
  });
  renderer.domElement.addEventListener("pointerup", (event) => finishCassetteDrag(event));
  renderer.domElement.addEventListener("pointercancel", (event) => finishCassetteDrag(event, true));
  renderer.domElement.addEventListener("pointerdown", (event) => {
    if (!showcasedTrophyName || editor.active) return;
    const trophy = shelfTrophies.find((entry) => entry.name === showcasedTrophyName);
    if (!trophy) return;
    roomInteractionPointer.set(
      ((event.clientX - canvasBounds.left) / canvasBounds.width) * 2 - 1,
      -((event.clientY - canvasBounds.top) / canvasBounds.height) * 2 + 1
    );
    editor.raycaster.setFromCamera(roomInteractionPointer, camera);
    const hit = editor.raycaster.intersectObject(trophy, true)[0];
    if (!hit) return;
    showcaseDragState = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTiltX: showcaseTilt.x,
      startTiltY: showcaseTilt.y
    };
    renderer.domElement.setPointerCapture(event.pointerId);
  });
  renderer.domElement.addEventListener("pointermove", (event) => {
    if (!showcaseDragState || !showcasedTrophyName) return;
    const dx = event.clientX - showcaseDragState.startX;
    const dy = event.clientY - showcaseDragState.startY;
    showcaseTilt.y = showcaseDragState.startTiltY + dx * 0.008;
    showcaseTilt.x = THREE.MathUtils.clamp(showcaseDragState.startTiltX + dy * 0.005, -0.9, 0.9);
    event.preventDefault();
  });
  renderer.domElement.addEventListener("pointerup", () => {
    showcaseDragState = null;
  });
  renderer.domElement.addEventListener("pointercancel", () => {
    showcaseDragState = null;
  });
  renderer.domElement.addEventListener("pointerleave", () => {
    showcaseDragState = null;
  });
  const editorPanel = createRoomEditor();

  function isCreatorAccount() {
    const creatorAliases = ["mateo", "mateoleuillier", "mateo leuillier", "1", "true"];
    const localCreatorHosts = ["localhost", "127.0.0.1", "::1", "[::1]"];
    const hostname = window.location.hostname.toLowerCase();

    if (localCreatorHosts.includes(hostname)) {
      return true;
    }

    const searchValues = [
      new URLSearchParams(window.location.search).get("creator"),
      window.localStorage.getItem("portfolio.creator"),
      (() => {
        const cookieEntry = document.cookie
          .split("; ")
          .find((entry) => entry.startsWith("portfolio_creator="));
        return cookieEntry ? cookieEntry.split("=")[1] : null;
      })(),
      window.__creatorAccount || null
    ].filter(Boolean);

    return searchValues.some((value) => {
      const normalized = String(value).trim().toLowerCase();
      return creatorAliases.includes(normalized);
    });
  }

  const editorToggle = document.createElement("button");
  editorToggle.className = "room-editor-toggle";
  editorToggle.type = "button";
  editorToggle.textContent = "ÉDITER LA PIÈCE";
  editorToggle.addEventListener("click", () => setEditorMode(!editor.active));

  if (isCreatorAccount()) {
    container.parentElement.appendChild(editorToggle);
  }

  renderer.domElement.addEventListener("pointerdown", (event) => {
    if (!editor.active || !editor.selected || event.button !== 0) return;
    editor.pointer.x = ((event.clientX - canvasBounds.left) / canvasBounds.width) * 2 - 1;
    editor.pointer.y = -((event.clientY - canvasBounds.top) / canvasBounds.height) * 2 + 1;
    editor.raycaster.setFromCamera(editor.pointer, camera);
    const selectedObject = editor.selected.object;
    const planeY = selectedObject.position.y;
    editor.floor.constant = -planeY;
    if (!editor.raycaster.ray.intersectPlane(editor.floor, editor.dragStartPoint)) return;
    editor.objectStartPosition.copy(selectedObject.position);
    editor.dragging = true;
    renderer.domElement.setPointerCapture(event.pointerId);
  });
  renderer.domElement.addEventListener("pointermove", (event) => {
    if (!editor.active || !editor.cameraMode || editor.dragging) return;
    editor.yaw -= event.movementX * 0.003;
    editor.pitch = THREE.MathUtils.clamp(editor.pitch - event.movementY * 0.003, -1.45, 1.45);
    applyCameraRotation();
  });
  document.addEventListener("pointerlockchange", () => {
    if (document.pointerLockElement !== renderer.domElement && editor.cameraMode && !editor.pointerLockUnavailable) toggleCameraMode(false);
  });
  renderer.domElement.addEventListener("pointermove", (event) => {
    if (!editor.active || !editor.dragging || !editor.selected) return;
    editor.pointer.x = ((event.clientX - canvasBounds.left) / canvasBounds.width) * 2 - 1;
    editor.pointer.y = -((event.clientY - canvasBounds.top) / canvasBounds.height) * 2 + 1;
    editor.raycaster.setFromCamera(editor.pointer, camera);
    editor.floor.constant = -editor.objectStartPosition.y;
    if (editor.raycaster.ray.intersectPlane(editor.floor, editor.hitPoint)) {
      const dragDeltaX = editor.hitPoint.x - editor.dragStartPoint.x;
      const dragDeltaZ = editor.hitPoint.z - editor.dragStartPoint.z;
      const selectedObject = editor.selected.object;
      const nextX = editor.objectStartPosition.x + dragDeltaX;
      const nextZ = editor.objectStartPosition.z + dragDeltaZ;
      const roomBounds = {
        x: { min: -9.5, max: 9.5 },
        z: { min: -6.5, max: 2.2 }
      };
      const isWallTitle = selectedObject.name === "world-title-label" || selectedObject.userData?.editorId === "world-title-label";
      selectedObject.position.set(
        isWallTitle ? THREE.MathUtils.clamp(nextX, roomBounds.x.min, roomBounds.x.max) : nextX,
        editor.objectStartPosition.y,
        isWallTitle ? THREE.MathUtils.clamp(nextZ, roomBounds.z.min, roomBounds.z.max) : nextZ
      );
      selectedObject.updateMatrixWorld(true);
      scene.updateMatrixWorld(true);
      syncEditorFields();
      saveEditorPositions();
    }
  });
  renderer.domElement.addEventListener("pointerup", () => { editor.dragging = false; });
  renderer.domElement.addEventListener("pointercancel", () => { editor.dragging = false; });
  loadRoomProps();
  const ready = loadConfiguredPositions().then(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const compile = renderer.compileAsync
        ? renderer.compileAsync(scene, camera)
        : Promise.resolve().then(() => renderer.compile(scene, camera));
      Promise.resolve(compile).catch(() => {}).then(resolve);
    }));
  }));
  // Le survol d'un objet bascule le rendu sur le composer (OutlinePass) : three.js doit alors compiler
  // une 2e variante de TOUS les shaders (rendu vers texture) + ceux de l'OutlinePass, ce qui
  // provoquait un à-coup au premier survol. On le fait en avance, pendant le chargement.
  function prewarmOutlinePipeline(withRealPass) {
    const previousTarget = renderer.getRenderTarget();
    try {
      renderer.setRenderTarget(composer.readBuffer);
      if (renderer.compileAsync) renderer.compileAsync(scene, camera).catch(() => {});
      else renderer.compile(scene, camera);
    } catch (error) {
      console.warn("Préchauffage du rendu de contour impossible.", error);
    } finally {
      renderer.setRenderTarget(previousTarget);
    }
    if (!withRealPass || outlinePass.selectedObjects.length > 0) return;
    let sample = null;
    scene.traverse((object) => {
      if (!sample && object.isMesh && object.visible && object.geometry) sample = object;
    });
    if (!sample) return;
    outlinePass.selectedObjects = [sample]; // compile aussi les passes internes de l'OutlinePass
    composer.render();
    outlinePass.selectedObjects = [];
  }
  ready.then(() => {
    prewarmOutlinePipeline(true);
    requestAnimationFrame(render);
    // Les modèles 3D arrivent progressivement : on complète pour les derniers matériaux chargés.
    window.setTimeout(() => prewarmOutlinePipeline(false), 2500);
    window.setTimeout(() => prewarmOutlinePipeline(false), 6000);
  });

  return {
    ready,
    updateScreen(project, isEjected = false) {
      drawRoomScreen(project, isEjected);
    },
    setCassetteInserted(index, isInserted) {
      cassetteStates.set(index, isInserted);
      if (roomCassettes[index]) roomCassettes[index].visible = !isInserted;
      markShadowsDirty();
    },
    setCassetteSelectHandler(handler) {
      roomCassetteSelectHandler = handler;
    },
    setTelevisionHandler(handler) {
      roomTelevisionHandler = handler;
    },
    setTelevisionActionHandler(handler) {
      roomTelevisionActionHandler = handler;
    },
    activateTelevisionFeatures() {
      activateRoomTelevisionFeatures();
    },
    setCupHandler(handler) {
      roomCupHandler = handler;
    },
    setPhoneHandler(handler) {
      roomPhoneHandler = handler;
    },
    setLaptopHandler(handler) {
      roomLaptopHandler = handler;
    },
    setReturnHandler(handler) {
      roomReturnHandler = handler;
    },
    setProjectsHandler(handler) {
      roomProjectsHandler = handler;
    },
    setTrophySelectHandler(handler) {
      roomTrophySelectHandler = handler;
    },
    closeTrophyShowcase,
    // Lets a caller know exactly once the camera has finished travelling to
    // the "Mes Projets" position (i.e. focusOnProjects has completed), so
    // heavier work (loading the television/cassette close-up 3D modules)
    // can be deferred until it's actually needed instead of racing the
    // initial page load. If the destination was already reached before this
    // is called, the handler fires immediately rather than being missed.
    onProjectsFocusReached(handler) {
      if (projectsFocusReached) {
        handler();
        return;
      }
      projectsFocusHandler = handler;
    },
    focusOnProjects,
    focusOnInitialView,
    startIntroTransition,
    focusOnAchievements,
    focusOnCameraIndex
  };
}

function addZone(scene, surface, width, depth, position) {
  // The room now keeps a single classic floor without any overlay trays.
}

function addSofaL(scene, surface, wood) {
  const group = furnitureGroup(scene, "sofa", "Canapé en L");
  group.add(box(5.2, 0.36, 1.35, surface, [3.5, 0.65, 1.85]));
  group.add(box(1.35, 0.36, 3.9, surface, [1.6, 0.65, 0.45]));
  group.add(box(5.2, 1.45, 0.3, surface, [3.5, 1.35, 2.45]));
  group.add(box(0.3, 1.45, 3.9, surface, [1.0, 1.35, 0.45]));
  group.add(box(5.2, 0.2, 1.5, wood, [3.5, 0.28, 1.85]));
  group.add(box(0.2, 0.4, 3.7, wood, [1.6, 0.22, 0.45]));
  centerFurniturePivot(group);
}

function addDiningTable(scene, surface, wood) {
  const group = furnitureGroup(scene, "dining-table", "Table et chaises");
  group.position.set(-5.5, 1.55, -2.2);

  loadSharedModel("assets/models/furniture/table.mtl", "assets/models/furniture/table.obj").then((template) => {
    const model = template.clone();
    model.name = "dining-table-model";
    fitModelToHeight(model, 2.6);
    model.rotation.y = Math.PI / 2;
    model.position.set(0, -0.35, 0);
    model.traverse((part) => {
      if (!part.isMesh) return;
      part.castShadow = true;
      part.receiveShadow = true;
      const materials = Array.isArray(part.material) ? part.material : [part.material];
      materials.forEach((materialItem) => {
        if (!materialItem.map) return;
        materialItem.map.magFilter = THREE.NearestFilter;
        materialItem.map.minFilter = THREE.NearestFilter;
        materialItem.map.anisotropy = 1;
        materialItem.map.needsUpdate = true;
      });
    });
    group.add(model);
  }, (error) => console.error("Impossible de charger le modèle de table.", error));

  return group;
}

function addCoffeeTable(scene, surface, wood) {
  const group = furnitureGroup(scene, "coffee-table", "Table basse");
  group.position.set(-2.6, 0, -1.8);

  const tableTop = box(2.2, 0.18, 1.3, surface, [0, 0.46, 0]);
  const legMaterial = material(0x3d312b, 0.82);
  const tableLegPositions = [
    [-0.9, 0.2, -0.45],
    [0.9, 0.2, -0.45],
    [-0.9, 0.2, 0.45],
    [0.9, 0.2, 0.45]
  ];
  tableLegPositions.forEach(([x, y, z]) => {
    group.add(box(0.12, 0.46, 0.12, legMaterial, [x, y, z]));
  });

  const lampBase = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.2, 0.08, 14), material(0x2d2d2d, 0.62));
  lampBase.position.set(0, 0.54, 0);

  const lampStem = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.52, 10), material(0x9a8b7d, 0.48));
  lampStem.position.set(0, 0.83, 0);

  const lampShade = new THREE.Mesh(
    new THREE.ConeGeometry(0.34, 0.52, 20),
    new THREE.MeshStandardMaterial({
      color: 0xe1c18c,
      emissive: 0x8c5d1d,
      emissiveIntensity: 0.38,
      roughness: 0.42,
      metalness: 0.1
    })
  );
  lampShade.position.set(0, 1.18, 0);
  lampShade.rotation.x = Math.PI;

  const lampGlow = new THREE.PointLight(0xffd8a3, 1.6, 7.5, 2.2);
  lampGlow.position.set(0, 1.28, 0);
  lampGlow.castShadow = false;
  lampGlow.decay = 2;

  group.add(tableTop, lampBase, lampStem, lampShade, lampGlow);
  return group;
}

function addKitchen(scene, counter, wood) {
  const group = furnitureGroup(scene, "kitchen", "Cuisine / îlot");
  group.add(box(4.5, 0.95, 1.7, counter, [-6.3, 0.55, 2.65]));
  group.add(box(4.7, 0.12, 1.9, wood, [-6.3, 1.08, 2.65]));
  group.add(box(1.45, 0.82, 1.25, material(0x323d39, 0.7), [-6.3, 1.47, 2.65]));
  group.add(box(0.08, 1.8, 0.08, wood, [-8.45, 0.9, 2.65]));
  group.add(box(0.08, 1.8, 0.08, wood, [-4.15, 0.9, 2.65]));
  centerFurniturePivot(group);
}