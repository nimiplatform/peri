import type {
  NimiModelPillIntrinsicProps,
  NimiShellIntrinsicProps,
} from "@nimiplatform/app-shell";

declare module "react" {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      "nimi-shell": NimiShellIntrinsicProps;
      "nimi-model-pill": NimiModelPillIntrinsicProps;
    }
  }
}
