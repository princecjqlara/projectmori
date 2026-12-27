import Image from "next/image";

export function MoriLogo() {
  return (
    <span className="mori-logo">
      <Image src="/mori-logo.png" width={1254} height={1254} alt="Mori" sizes="150px" loading="eager" />
    </span>
  );
}
