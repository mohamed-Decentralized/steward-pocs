export type HardwarePackageKey = "standard" | "remote" | "basic";

export interface DeliverableTemplate {
  key: string;
  label: string;
  description: string;
  minutes: 30 | 45 | 60;
  defaultChecked: boolean;
}

export interface PackageSpec {
  key: HardwarePackageKey;
  label: string;
  hardware: string;
  deliverables: DeliverableTemplate[];
}

export const PACKAGE_SPECS: Record<HardwarePackageKey, PackageSpec> = {
  standard: {
    key: "standard",
    label: "Standard Kit",
    hardware: '16" MacBook Pro M3 Max, 36GB RAM · 27" 4K Monitor',
    deliverables: [
      {
        key: "laptop",
        label: "Provision & enroll laptop",
        description: "Configure OS, disk encryption, and MDM profile for the new hire.",
        minutes: 60,
        defaultChecked: true,
      },
      {
        key: "peripherals",
        label: "Pack monitor & dock",
        description: "Prepare 27-inch 4K monitor, Thunderbolt dock, and cables.",
        minutes: 30,
        defaultChecked: true,
      },
      {
        key: "dispatch",
        label: "Stage desk setup / shipping",
        description: "Place hardware on the assigned desk or dispatch courier shipment.",
        minutes: 30,
        defaultChecked: false,
      },
    ],
  },
  remote: {
    key: "remote",
    label: "Remote Kit",
    hardware: "ThinkPad X1 Carbon Gen 12, 32GB RAM · YubiKey 5C NFC",
    deliverables: [
      {
        key: "laptop",
        label: "Provision remote ThinkPad & VPN",
        description: "Enroll laptop in zero-touch MDM and pre-configure VPN access.",
        minutes: 60,
        defaultChecked: true,
      },
      {
        key: "security_key",
        label: "Pair YubiKey & courier parcel",
        description: "Register hardware security key and ship tracked package to hire.",
        minutes: 45,
        defaultChecked: true,
      },
    ],
  },
  basic: {
    key: "basic",
    label: "Basic Kit",
    hardware: '14" MacBook Pro M3, 18GB RAM · Dell UltraSharp 32"',
    deliverables: [
      {
        key: "laptop",
        label: "Prepare laptop & display",
        description: "Configure 14-inch MacBook Pro and attach Dell UltraSharp monitor.",
        minutes: 45,
        defaultChecked: true,
      },
      {
        key: "dispatch",
        label: "Confirm Day-1 workstation ready",
        description: "Verify power, peripherals, and desk placement.",
        minutes: 30,
        defaultChecked: false,
      },
    ],
  },
};

/** Resolves a valid package spec with fallback to standard. */
export function getPackageSpec(pkg?: string): PackageSpec {
  if (pkg && pkg in PACKAGE_SPECS) {
    return PACKAGE_SPECS[pkg as HardwarePackageKey];
  }
  return PACKAGE_SPECS.standard;
}
