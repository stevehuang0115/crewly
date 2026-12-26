/**
 * MarketplaceDetail Page Tests
 *
 * Tests for the marketplace item detail page including rendering,
 * install/uninstall actions, and error states.
 *
 * @module pages/MarketplaceDetail.test
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import MarketplaceDetail from './MarketplaceDetail';
import type { MarketplaceItemWithStatus } from '../types/marketplace.types';

// Mock lucide-react icons
// Partial mock: real icons for library components, stubs for test-id lookups.
vi.mock('lucide-react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('lucide-react')>()),
  ArrowLeft: () => <svg data-testid="arrow-left-icon" />,
  Star: () => <svg data-testid="star-icon" />,
  Download: () => <svg data-testid="download-icon" />,
  Package: () => <svg data-testid="package-icon" />,
  Check: () => <svg data-testid="check-icon" />,
  ArrowUp: () => <svg data-testid="arrow-up-icon" />,
  User: () => <svg data-testid="user-icon" />,
  Calendar: () => <svg data-testid="calendar-icon" />,
  Tag: () => <svg data-testid="tag-icon" />,
  Shield: () => <svg data-testid="shield-icon" />,
  X: () => <svg data-testid="x-icon" />,
}));

// Mock marketplace service
const mockFetchItem = vi.fn();
const mockInstall = vi.fn();
const mockUninstall = vi.fn();

vi.mock('../services/marketplace.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/marketplace.service')>()),
  fetchMarketplaceItem: (...args: unknown[]) => mockFetchItem(...args),
  installMarketplaceItem: (...args: unknown[]) => mockInstall(...args),
  uninstallMarketplaceItem: (...args: unknown[]) => mockUninstall(...args),
}));

// Mock navigate
const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

/** Create a mock marketplace item for testing */
function createMockItem(overrides: Partial<MarketplaceItemWithStatus> = {}): MarketplaceItemWithStatus {
  return {
    id: 'skill-1',
    type: 'skill',
    name: 'Test Skill',
    description: 'A detailed test skill for testing purposes',
    author: 'Test Author',
    version: '1.0.0',
    category: 'development',
    tags: ['test', 'automation'],
    license: 'MIT',
    downloads: 2500,
    rating: 4.5,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-06-01T00:00:00Z',
    assets: {},
    installStatus: 'not_installed',
    metadata: { readme: '# Test Skill\n\nThis is a test skill README.' },
    ...overrides,
  };
}

/** Wrapper that renders the detail page at /marketplace/:id */
const TestWrapper: React.FC<{ id?: string }> = ({ id = 'skill-1' }) => (
  <MemoryRouter initialEntries={[`/marketplace/${id}`]}>
    <Routes>
      <Route path="/marketplace/:id" element={<MarketplaceDetail />} />
      <Route path="/marketplace" element={<div>Marketplace List</div>} />
    </Routes>
  </MemoryRouter>
);

describe('MarketplaceDetail Page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchItem.mockResolvedValue(createMockItem());
  });

  describe('Provenance', () => {
    it('marks an official item and says it comes from the Crewly library', async () => {
      mockFetchItem.mockResolvedValue(createMockItem({ official: true, author: 'Crewly Team' }));
      render(<TestWrapper />);
      await waitFor(() => expect(screen.getByTestId('item-official')).toHaveTextContent('Crewly official'));
      expect(screen.getByTestId('item-provenance')).toHaveTextContent('official Crewly library');
    });

    it('names the author of a public third-party item and shows no official mark', async () => {
      mockFetchItem.mockResolvedValue(createMockItem({ official: false, author: 'Acme Labs', registrySource: 'public' }));
      render(<TestWrapper />);
      await waitFor(() => expect(screen.getByTestId('item-provenance')).toHaveTextContent('Third-party skill by Acme Labs'));
      expect(screen.queryByTestId('item-official')).not.toBeInTheDocument();
      expect(screen.queryByTestId('item-local')).not.toBeInTheDocument();
    });

    it('uses the item type in the third-party sentence', async () => {
      mockFetchItem.mockResolvedValue(createMockItem({ official: false, author: 'Acme Labs', registrySource: 'public', type: 'model' }));
      render(<TestWrapper />);
      await waitFor(() => expect(screen.getByTestId('item-provenance')).toHaveTextContent('Third-party 3D model by Acme Labs'));
    });

    it('says "Made on this machine" for a local entry, also when it claims Crewly Team', async () => {
      mockFetchItem.mockResolvedValue(createMockItem({ official: false, author: 'Crewly Team', registrySource: 'local' }));
      render(<TestWrapper />);
      await waitFor(() => expect(screen.getByTestId('item-provenance')).toHaveTextContent('Made on this machine'));
      expect(screen.getByTestId('item-provenance')).not.toHaveTextContent('Third-party');
      expect(screen.getByTestId('item-local')).toHaveTextContent('Made on this machine');
      expect(screen.queryByTestId('item-official')).not.toBeInTheDocument();
    });
  });

  describe('Rendering', () => {
    it('should render item name and description', async () => {
      render(<TestWrapper />);

      await waitFor(() => {
        expect(screen.getByTestId('item-name')).toHaveTextContent('Test Skill');
        expect(screen.getByTestId('item-description')).toHaveTextContent('A detailed test skill');
      });
    });

    it('should render back to marketplace link', async () => {
      render(<TestWrapper />);

      await waitFor(() => {
        expect(screen.getByTestId('back-to-marketplace')).toBeInTheDocument();
      });
    });

    it('should navigate back on back button click', async () => {
      render(<TestWrapper />);

      await waitFor(() => {
        expect(screen.getByTestId('back-to-marketplace')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId('back-to-marketplace'));
      expect(mockNavigate).toHaveBeenCalledWith('/marketplace');
    });

    it('should display item metadata (author, rating, downloads, license)', async () => {
      render(<TestWrapper />);

      await waitFor(() => {
        expect(screen.getByText('Test Author')).toBeInTheDocument();
        expect(screen.getByText('4.5')).toBeInTheDocument();
        expect(screen.getByText('2.5k')).toBeInTheDocument();
        expect(screen.getByText('MIT')).toBeInTheDocument();
      });
    });

    it('should display tags', async () => {
      render(<TestWrapper />);

      await waitFor(() => {
        expect(screen.getByText('test')).toBeInTheDocument();
        expect(screen.getByText('automation')).toBeInTheDocument();
      });
    });

    it('should display README content', async () => {
      render(<TestWrapper />);

      await waitFor(() => {
        expect(screen.getByTestId('readme-section')).toBeInTheDocument();
        expect(screen.getByText(/# Test Skill/)).toBeInTheDocument();
      });
    });

    it('should show "No README available" when readme is missing', async () => {
      mockFetchItem.mockResolvedValue(createMockItem({ metadata: {} }));

      render(<TestWrapper />);

      await waitFor(() => {
        expect(screen.getByText('No README available for this item.')).toBeInTheDocument();
      });
    });

    it('should display type badge', async () => {
      render(<TestWrapper />);

      await waitFor(() => {
        expect(screen.getByText('Skill')).toBeInTheDocument();
      });
    });

    it('should display version', async () => {
      render(<TestWrapper />);

      await waitFor(() => {
        expect(screen.getByText('v1.0.0')).toBeInTheDocument();
      });
    });
  });

  describe('Loading State', () => {
    it('should show loading state initially', () => {
      mockFetchItem.mockReturnValue(new Promise(() => {}));

      render(<TestWrapper />);

      expect(screen.getByText('Loading item details...')).toBeInTheDocument();
    });
  });

  describe('Error State', () => {
    it('should show error when fetch fails', async () => {
      mockFetchItem.mockRejectedValue(new Error('Not found'));

      render(<TestWrapper />);

      await waitFor(() => {
        expect(screen.getByText('Failed to load item details')).toBeInTheDocument();
      });
    });
  });

  describe('Locked paid items', () => {
    it('shows a disabled "Requires Pro" and the included-with line when accessible is false', async () => {
      mockFetchItem.mockResolvedValue(createMockItem({ installStatus: 'not_installed', accessible: false }));
      render(<TestWrapper />);
      const locked = await screen.findByTestId('locked-btn');
      expect(locked).toBeDisabled();
      expect(locked).toHaveTextContent('Requires Pro');
      expect(screen.getByTestId('item-locked-note')).toHaveTextContent('Included with Pro and Enterprise');
      expect(screen.queryByTestId('install-btn')).not.toBeInTheDocument();
    });

    it.each([[true], [undefined]])('keeps Install when accessible is %s', async (accessible) => {
      mockFetchItem.mockResolvedValue(createMockItem({ installStatus: 'not_installed', accessible }));
      render(<TestWrapper />);
      expect(await screen.findByTestId('install-btn')).toBeInTheDocument();
      expect(screen.queryByTestId('locked-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('item-locked-note')).not.toBeInTheDocument();
    });

    it('keeps Uninstall for an installed item that is not accessible', async () => {
      mockFetchItem.mockResolvedValue(createMockItem({ installStatus: 'installed', accessible: false }));
      render(<TestWrapper />);
      expect(await screen.findByTestId('uninstall-btn')).toBeInTheDocument();
      expect(screen.queryByTestId('locked-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('item-locked-note')).not.toBeInTheDocument();
    });

    it('shows the server reason when an install is refused', async () => {
      mockInstall.mockRejectedValue(
        Object.assign(new Error('Request failed with status code 403'), {
          isAxiosError: true,
          response: { status: 403, data: { error: 'Needs a Pro plan.' } },
        }),
      );
      render(<TestWrapper />);
      fireEvent.click(await screen.findByTestId('install-btn'));
      expect(await screen.findByText('Needs a Pro plan.')).toBeInTheDocument();
      expect(screen.queryByText(/status code 403/)).not.toBeInTheDocument();
    });
  });

  describe('Install/Uninstall Actions', () => {
    it('should show Install button for not_installed items', async () => {
      render(<TestWrapper />);

      await waitFor(() => {
        expect(screen.getByTestId('install-btn')).toBeInTheDocument();
      });
    });

    it('should call installMarketplaceItem on install', async () => {
      mockInstall.mockResolvedValue({ success: true, message: 'Installed' });

      render(<TestWrapper />);

      await waitFor(() => {
        expect(screen.getByTestId('install-btn')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId('install-btn'));

      await waitFor(() => {
        expect(mockInstall).toHaveBeenCalledWith('skill-1');
      });
    });

    it('should show Uninstall button for installed items', async () => {
      mockFetchItem.mockResolvedValue(createMockItem({ installStatus: 'installed' }));

      render(<TestWrapper />);

      await waitFor(() => {
        expect(screen.getByTestId('uninstall-btn')).toBeInTheDocument();
      });
    });

    it('should say Installed for installed items', async () => {
      mockFetchItem.mockResolvedValue(createMockItem({ installStatus: 'installed' }));

      render(<TestWrapper />);

      await waitFor(() => {
        expect(screen.getByText('Installed')).toBeInTheDocument();
      });
    });
  });
});
