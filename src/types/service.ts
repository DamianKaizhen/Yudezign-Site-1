/**
 * Service Page Type Definitions
 *
 * Defines the structure for service/product detail pages.
 */

export interface ServiceData {
  slug: string;
  name: string;
  metaTitle: string;
  metaDescription: string;
  keywords: string[];
  heroImage: string;
  icon: string;
  overview: string;
  portfolioCategory?: 'kitchens' | 'closets' | 'vanities' | 'custom' | 'commercial';
  /** Optional marketing video (repo /portfolio/videos/*.mp4) shown in its own section. */
  video?: string;
  /** Poster image for the marketing video. */
  videoPoster?: string;
  /** Purpose-built organizer components, rendered as a grid. */
  organizers?: { name: string; description: string }[];
  /** A real design shown as a 3D model on the page: `sku` names its model in public/gallery/assets/models. */
  exhibit?: { sku: string; title: string; text: string; /** a whole room, viewed from inside */ room?: boolean };
  /** Hardware finish options offered for this service. */
  hardwareOptions?: string[];
  /** Style options shown as cards. */
  designOptions?: ServiceDesignOption[];
  /** Materials: a plain name, or a card with detail. */
  materials?: (string | ServiceMaterial)[];
  /** Feature bullets: a plain line, or an object with a title. */
  features?: (string | { title: string; [key: string]: unknown })[];
  faqs?: { question: string; answer: string }[];
  /** Slugs of related services. */
  relatedServices?: string[];
  [key: string]: unknown; // Allow additional properties for flexibility
}

export interface ServiceDesignOption {
  title?: string;
  style?: string;
  description?: string;
  features?: string[];
  [key: string]: unknown;
}

export interface ServiceMaterial {
  name: string;
  description?: string;
  priceRange?: string;
  [key: string]: unknown;
}
