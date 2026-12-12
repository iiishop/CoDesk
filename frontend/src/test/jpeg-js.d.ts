declare module "jpeg-js" {
  export interface DecodeOptions {
    colorTransform?: boolean;
    useTArray?: boolean;
    formatAsRGBA?: boolean;
    tolerantDecoding?: boolean;
    maxResolutionInMP?: number;
    maxMemoryUsageInMB?: number;
  }
  export interface DecodedJpeg {
    width: number;
    height: number;
    data: Uint8Array;
  }
  export interface RawImageData {
    width: number;
    height: number;
    data: Uint8Array;
  }
  export function decode(
    jpegData: Uint8Array,
    opts?: DecodeOptions,
  ): DecodedJpeg;
  export function encode(
    imgData: RawImageData,
    quality?: number,
  ): { data: Uint8Array; width: number; height: number };
}
