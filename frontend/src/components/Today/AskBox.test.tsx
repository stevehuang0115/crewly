import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AskBox, FOCUS_ASK_EVENT } from './AskBox';
import { chatService } from '@/services/chat.service';

vi.mock('@/services/chat.service', () => ({ chatService: { sendMessage: vi.fn() } }));

const show = () => render(<MemoryRouter><AskBox /></MemoryRouter>);

describe('AskBox', () => {
  beforeEach(() => vi.clearAllMocks());

  it('hands what was typed to the orchestrator on Enter and says so', async () => {
    vi.mocked(chatService.sendMessage).mockResolvedValue({} as never);
    show();
    const box = screen.getByLabelText('What do you need done?');
    fireEvent.change(box, { target: { value: '  Draft the launch post  ' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('ask-status')).toHaveTextContent('Handed to your orchestrator'));
    expect(chatService.sendMessage).toHaveBeenCalledWith({ content: 'Draft the launch post' });
    expect(box).toHaveValue('');
    expect(screen.getByRole('link', { name: 'See the conversation' })).toHaveAttribute('href', '/team-chat');
  });

  it('keeps the text when sending fails, and sends nothing when empty', async () => {
    vi.mocked(chatService.sendMessage).mockRejectedValue(new Error('down'));
    show();
    const box = screen.getByLabelText('What do you need done?');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(chatService.sendMessage).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: 'Hello' } });
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(chatService.sendMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Hand it over' }));
    await waitFor(() => expect(screen.getByTestId('ask-status')).toHaveTextContent('did not go through'));
    expect(box).toHaveValue('Hello');
  });

  it('takes the cursor when asked to', () => {
    show();
    window.dispatchEvent(new Event(FOCUS_ASK_EVENT));
    expect(screen.getByLabelText('What do you need done?')).toHaveFocus();
  });
});
